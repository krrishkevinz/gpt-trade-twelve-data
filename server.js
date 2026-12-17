import express from "express";
import cors from "cors";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = express();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.static(__dirname));

// Reduced to 4 key timeframes to stay safely under Twelve Data's 8 credits/min limit
const TIMEFRAMES = ["15min", "1h", "4h", "1day"];

function ema(values, period) {
  if (!values.length) return 0;
  const k = 2 / (period + 1);
  let result = values[0];
  for (let i = 1; i < values.length; i++) {
    result = values[i] * k + result * (1 - k);
  }
  return result;
}

function wilderRsi(values, period = 14) {
  if (values.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];
    if (change > 0) gains += change;
    else losses -= change;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function getRiskSettings(symbol, style) {
  const isGold = symbol.toUpperCase().includes("XAU");
  const isCrypto = symbol.toUpperCase().includes("BTC");

  if (isGold) {
    return {
      riskMultiplier: style === "scalping" ? 2.0 : 2.8,
      rewardRatio: 1.8,
      rangeFilter: 0.30,
      momentumFilter: 0.45
    };
  }
  if (isCrypto) {
    return {
      riskMultiplier: style === "scalping" ? 1.8 : 2.5,
      rewardRatio: 2.0,
      rangeFilter: 0.30,
      momentumFilter: 0.45
    };
  }
  return {
    riskMultiplier: style === "scalping" ? 1.2 : 1.8,
    rewardRatio: 2.0,
    rangeFilter: 0.25,
    momentumFilter: 0.35
  };
}

function analyse(candles, symbol = "EUR/USD") {
  const data = [...candles].reverse();
  const closes = data.map(c => Number(c.close));
  const highs = data.map(c => Number(c.high));
  const lows = data.map(c => Number(c.low));

  if (closes.length < 55 || closes.some(v => !Number.isFinite(v))) {
    throw new Error("Not enough valid candle data");
  }

  const fast = ema(closes, 20);
  const slow = ema(closes, 50);
  const momentum = closes.at(-1) - closes.at(-6);
  const rsi = wilderRsi(closes, 14);
  const last = closes.at(-1);

  let atr = 0;
  for (let i = Math.max(1, data.length - 14); i < data.length; i++) {
    atr += Math.max(
      highs[i] - lows[i],
      Math.abs(highs[i] - closes[i - 1]),
      Math.abs(lows[i] - closes[i - 1])
    );
  }
  atr /= 14;

  const settings = getRiskSettings(symbol, "swing");
  const emaGap = Math.abs(fast - slow);
  const isRanging = emaGap < atr * settings.rangeFilter;
  const strongMomentum = Math.abs(momentum) >= atr * settings.momentumFilter;
  const rsiBlocksBuy = rsi > 70;
  const rsiBlocksSell = rsi < 30;

  let score = 0;
  if (!isRanging) {
    if (fast > slow) score += 2;
    if (fast < slow) score -= 2;
    if (last > fast) score++;
    if (last < fast) score--;
  }
  if (strongMomentum) {
    if (momentum > 0) score += 2;
    if (momentum < 0) score -= 2;
  }
  if (rsi > 52 && rsi < 70) score++;
  if (rsi < 48 && rsi > 30) score--;

  let direction = "MIXED";
  if (score >= 3 && !rsiBlocksBuy) direction = "BUY";
  if (score <= -3 && !rsiBlocksSell) direction = "SELL";
  if (isRanging) direction = "MIXED";

  const recentHigh = Math.max(...highs.slice(-20));
  const recentLow = Math.min(...lows.slice(-20));

  return {
    direction, score, last, fast, slow,
    momentum, rsi, atr,
    recentHigh, recentLow,
    isRanging
  };
}

async function getCandles(symbol, interval, apiKey) {
  const url = new URL("https://api.twelvedata.com/time_series");
  url.searchParams.set("symbol", symbol);
  url.searchParams.set("interval", interval);
  url.searchParams.set("outputsize", "100");
  url.searchParams.set("apikey", apiKey);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(url, { signal: controller.signal });
    const data = await response.json();

    if (!response.ok || data.status === "error" || !data.values) {
      throw new Error(data.message || `Data unavailable for ${interval}`);
    }
    return data.values;
  } finally {
    clearTimeout(timeout);
  }
}

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.get("/api/health", (req, res) => {
  res.json({ status: "online" });
});

app.post("/api/signal", async (req, res) => {
  try {
    const symbol = req.body.symbol;
    const selected = req.body.timeframe || req.body.interval || "4h";
    const style = req.body.style || "swing";
    const apiKey = req.body.apiKey || req.body.apikey ||
                   process.env.TWELVE_DATA_API_KEY;

    if (!symbol || !apiKey) {
      return res.status(400).json({ error: "Symbol and Twelve Data API key are required" });
    }
    if (!TIMEFRAMES.includes(selected)) {
      return res.status(400).json({ error: "Unsupported timeframe" });
    }

    const results = await Promise.all(
      TIMEFRAMES.map(async timeframe => {
        const candles = await getCandles(symbol, timeframe, apiKey);
        return { timeframe, analysis: analyse(candles, symbol) };
      })
    );

    const selectedResult = results.find(x => x.timeframe === selected);
    const a = selectedResult.analysis;

    const buys = results.filter(x => x.analysis.direction === "BUY").length;
    const sells = results.filter(x => x.analysis.direction === "SELL").length;
    const mixed = results.filter(x => x.analysis.direction === "MIXED").length;

    // Need at least 3 of 4 timeframes aligned
    let signal = "NO SETUP";
    if (buys >= 3 && a.direction === "BUY") signal = "BUY";
    if (sells >= 3 && a.direction === "SELL") signal = "SELL";

    if (signal === "NO SETUP") {
      return res.status(422).json({
        error: "No confirmed setup. Need at least 3 aligned timeframes."
      });
    }

    const alignedCount = signal === "BUY" ? buys : sells;
    const confidence = Math.min(
      95,
      Math.round(55 + alignedCount * 6 + Math.abs(a.score) * 3 - mixed * 2)
    );

    const settings = getRiskSettings(symbol, style);
    const stopDistance = Math.max(a.atr * settings.riskMultiplier, a.last * 0.0001);
    const rewardDistance = stopDistance * settings.rewardRatio;

    const entry = a.last;
    const stopLoss = signal === "BUY" ? entry - stopDistance : entry + stopDistance;
    const takeProfit = signal === "BUY" ? entry + rewardDistance : entry - rewardDistance;

    const precision = entry > 500 ? 2 : entry > 50 ? 3 : entry > 5 ? 4 : 5;

    const readings = [
      { name: "Trend", value: a.direction === "MIXED" ? "Mixed" : a.direction },
      { name: "EMA 20/50", value: a.fast > a.slow ? "Bullish" : "Bearish" },
      { name: "Momentum", value: a.momentum > 0 ? "Positive" : "Negative" },
      { name: "RSI", value: a.rsi.toFixed(1) },
      { name: "Move in selected timeframe", value: ((a.momentum / a.last) * 100).toFixed(3) + "%" },
      { name: "Level above / below", value: a.recentHigh.toFixed(precision) + " / " + a.recentLow.toFixed(precision) },
      { name: "Session", value: "Session information not supplied by feed" },
      { name: "Summary", value: `${buys} bullish / ${sells} bearish / ${mixed} mixed timeframes` }
    ];

    const forecasts = results.map(item => {
      const x = item.analysis;
      const baseDir = x.momentum >= 0 ? "UP" : "DOWN";
      const scoreStrength = Math.min(85, 50 + Math.abs(x.score) * 6);

      const candle1Dir = baseDir;
      const candle2Dir = x.rsi > 65 ? "DOWN"
                       : x.rsi < 35 ? "UP"
                       : baseDir;

      const c1Conf = Math.round(scoreStrength);
      const c2Conf = Math.max(50, c1Conf - 5);

      return {
        timeframe: item.timeframe,
        nextTwo: [
          { direction: candle1Dir, confidence: c1Conf },
          { direction: candle2Dir, confidence: c2Conf }
        ]
      };
    });

    res.json({
      symbol, signal, confidence,
      entry: entry.toFixed(precision),
      stopLoss: stopLoss.toFixed(precision),
      takeProfit: takeProfit.toFixed(precision),
      readings, forecasts
    });

  } catch (error) {
    res.status(502).json({ error: error.message || "Market data request failed" });
  }
});

async function runBacktest(req, res) {
  try {
    const params = req.method === "GET" ? req.query : req.body;
    const symbol = params.symbol || "EUR/USD";
    const interval = params.timeframe || "15min";
    const style = params.style || "swing";
    const apiKey = params.apiKey || params.apikey || process.env.TWELVE_DATA_API_KEY;

    if (!apiKey) {
      return res.status(400).json({ error: "API key required" });
    }

    const url = new URL("https://api.twelvedata.com/time_series");
    url.searchParams.set("symbol", symbol);
    url.searchParams.set("interval", interval);
    url.searchParams.set("outputsize", "500");
    url.searchParams.set("apikey", apiKey);

    const response = await fetch(url);
    const data = await response.json();

    if (!response.ok || data.status === "error" || !data.values) {
      return res.status(502).json({ error: data.message || "Data unavailable" });
    }

    const candles = [...data.values].reverse();

    let trades = [];
    let wins = 0, losses = 0, timeouts = 0;

    const settings = getRiskSettings(symbol, style);
    const maxHoldCandles =
      interval === "1min" ? 30 :
      interval === "5min" ? 40 :
      interval === "15min" ? 40 :
      interval === "30min" ? 40 :
      interval === "1h" ? 60 :
      interval === "4h" ? 60 : 50;

    for (let i = 55; i < candles.length - maxHoldCandles; i++) {
      const window = candles.slice(0, i + 1);
      const closes = window.map(c => Number(c.close));
      const highs = window.map(c => Number(c.high));
      const lows = window.map(c => Number(c.low));

      const fast = ema(closes, 20);
      const slow = ema(closes, 50);
      const momentum = closes.at(-1) - closes.at(-6);
      const rsiVal = wilderRsi(closes, 14);
      const last = closes.at(-1);

      let atr = 0;
      for (let j = Math.max(1, window.length - 14); j < window.length; j++) {
        atr += Math.max(
          highs[j] - lows[j],
          Math.abs(highs[j] - closes[j - 1]),
          Math.abs(lows[j] - closes[j - 1])
        );
      }
      atr /= 14;

      const emaGap = Math.abs(fast - slow);
      const isRanging = emaGap < atr * settings.rangeFilter;
      const strongMomentum = Math.abs(momentum) >= atr * settings.momentumFilter;
      const rsiBlocksBuy = rsiVal > 70;
      const rsiBlocksSell = rsiVal < 30;

      let score = 0;
      if (!isRanging) {
        if (fast > slow) score += 2;
        if (fast < slow) score -= 2;
        if (last > fast) score++;
        if (last < fast) score--;
      }
      if (strongMomentum) {
        if (momentum > 0) score += 2;
        if (momentum < 0) score -= 2;
      }
      if (rsiVal > 52 && rsiVal < 70) score++;
      if (rsiVal < 48 && rsiVal > 30) score--;

      let direction = "MIXED";
      if (score >= 3 && !rsiBlocksBuy) direction = "BUY";
      if (score <= -3 && !rsiBlocksSell) direction = "SELL";
      if (isRanging) direction = "MIXED";

      if (direction === "MIXED") continue;

      const entry = last;
      const stopDistance = Math.max(atr * settings.riskMultiplier, entry * 0.0001);
      const rewardDistance = stopDistance * settings.rewardRatio;
      const sl = direction === "BUY" ? entry - stopDistance : entry + stopDistance;
      const tp = direction === "BUY" ? entry + rewardDistance : entry - rewardDistance;

      let outcome = "TIMEOUT";
      for (let k = i + 1; k <= i + maxHoldCandles && k < candles.length; k++) {
        const h = Number(candles[k].high);
        const l = Number(candles[k].low);

        if (direction === "BUY") {
          if (l <= sl) { outcome = "LOSS"; break; }
          if (h >= tp) { outcome = "WIN"; break; }
        } else {
          if (h >= sl) { outcome = "LOSS"; break; }
          if (l <= tp) { outcome = "WIN"; break; }
        }
      }

      if (outcome === "WIN") wins++;
      else if (outcome === "LOSS") losses++;
      else timeouts++;

      trades.push({ direction, entry, sl, tp, outcome });
    }

    const total = trades.length;
    const winRate = total > 0 ? ((wins / total) * 100).toFixed(1) : "0.0";

    res.json({
      symbol,
      timeframe: interval,
      style,
      totalTrades: total,
      wins,
      losses,
      timeouts,
      winRate: winRate + "%"
    });

  } catch (error) {
    res.status(502).json({ error: error.message || "Backtest failed" });
  }
}

app.post("/api/backtest", runBacktest);
app.get("/api/backtest", runBacktest);

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => {
  console.log(`GPT Trade Pro running on port ${PORT}`);
});
