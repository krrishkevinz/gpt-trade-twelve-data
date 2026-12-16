
import express from "express";
import cors from "cors";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = express();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

app.use(cors());
app.use(express.json({ limit: "1mb" }));

// Serve the dashboard from the same Render service.
app.use(express.static(__dirname));

const TIMEFRAMES = [
  "1min", "5min", "15min", "30min", "1h", "4h", "1day"
];

function ema(values, period) {
  const k = 2 / (period + 1);
  let result = values[0];
  for (let i = 1; i < values.length; i++) {
    result = values[i] * k + result * (1 - k);
  }
  return result;
}

function rsi(values, period = 14) {
  let gains = 0;
  let losses = 0;

  for (let i = values.length - period; i < values.length; i++) {
    const change = values[i] - values[i - 1];
    if (change > 0) gains += change;
    else losses -= change;
  }

  if (losses === 0) return 100;
  const rs = (gains / period) / (losses / period);
  return 100 - 100 / (1 + rs);
}

function analyse(candles) {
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
  const strength = rsi(closes);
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

  let score = 0;
  if (fast > slow) score++;
  if (fast < slow) score--;
  if (last > fast) score++;
  if (last < fast) score--;
  if (momentum > 0) score++;
  if (momentum < 0) score--;
  if (strength > 52 && strength < 70) score++;
  if (strength < 48 && strength > 30) score--;

  const direction = score >= 2 ? "BUY" :
                    score <= -2 ? "SELL" : "MIXED";

  const recentHigh = Math.max(...highs.slice(-20));
  const recentLow = Math.min(...lows.slice(-20));

  return {
    direction, score, last, fast, slow,
    momentum, rsi: strength, atr,
    recentHigh, recentLow
  };
}

async function getCandles(symbol, interval, apiKey) {
  const url = new URL("https://api.twelvedata.com/time_series");
  url.searchParams.set("symbol", symbol);
  url.searchParams.set("interval", interval);
  url.searchParams.set("outputsize", "100");
  url.searchParams.set("apikey", apiKey);

  const response = await fetch(url);
  const data = await response.json();

  if (!response.ok || data.status === "error" || !data.values) {
    throw new Error(data.message || `Data unavailable for ${interval}`);
  }

  return data.values;
}

// Dashboard
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// Health check
app.get("/api/health", (req, res) => {
  res.json({ status: "online" });
});

// Signal engine
app.post("/api/signal", async (req, res) => {
  try {
    const symbol = req.body.symbol;
    const selected = req.body.timeframe || req.body.interval || "4h";
    const style = req.body.style || "swing";
    const apiKey = req.body.apiKey || req.body.apikey ||
                   process.env.TWELVE_DATA_API_KEY;

    if (!symbol || !apiKey) {
      return res.status(400).json({
        error: "Symbol and Twelve Data API key are required"
      });
    }

    if (!TIMEFRAMES.includes(selected)) {
      return res.status(400).json({
        error: "Unsupported timeframe"
      });
    }

    const results = await Promise.all(
      TIMEFRAMES.map(async timeframe => {
        const candles = await getCandles(symbol, timeframe, apiKey);
        return { timeframe, analysis: analyse(candles) };
      })
    );

    const selectedResult = results.find(x => x.timeframe === selected);
    const a = selectedResult.analysis;

    const buys = results.filter(x => x.analysis.direction === "BUY").length;
    const sells = results.filter(x => x.analysis.direction === "SELL").length;

    let signal = "NO SETUP";
    if (buys >= 4 && a.direction === "BUY") signal = "BUY";
    if (sells >= 4 && a.direction === "SELL") signal = "SELL";

    if (signal === "NO SETUP") {
      return res.status(422).json({
        error: "No confirmed setup. Timeframes are mixed or insufficiently aligned."
      });
    }

    const confidence = Math.min(
      95,
      Math.round(55 + Math.max(buys, sells) * 5 + Math.abs(a.score) * 3)
    );

    const riskMultiplier = style === "scalping" ? 1.2 : 1.8;
    const stopDistance = Math.max(a.atr * riskMultiplier, a.last * 0.0001);
    const rewardDistance = stopDistance * 2;

    const entry = a.last;
    const stopLoss = signal === "BUY"
      ? entry - stopDistance : entry + stopDistance;
    const takeProfit = signal === "BUY"
      ? entry + rewardDistance : entry - rewardDistance;

    const precision = entry < 1 ? 5 : 3;

    const readings = [
      { name: "Trend", value: a.direction === "MIXED" ? "Mixed" : a.direction },
      { name: "EMA 20/50", value: a.fast > a.slow ? "Bullish" : "Bearish" },
      { name: "Momentum", value: a.momentum > 0 ? "Positive" : "Negative" },
      { name: "RSI", value: a.rsi.toFixed(1) },
      { name: "Move in selected timeframe", value: ((a.momentum / a.last) * 100).toFixed(3) + "%" },
      { name: "Level above / below", value: a.recentHigh.toFixed(precision) + " / " + a.recentLow.toFixed(precision) },
      { name: "Session", value: "Session information not supplied by feed" },
      { name: "Summary", value: `${buys} bullish / ${sells} bearish timeframes` }
    ];

    const forecasts = results.map(item => {
      const x = item.analysis;
      const direction = x.direction === "MIXED"
        ? (x.momentum >= 0 ? "UP" : "DOWN")
        : x.direction === "BUY" ? "UP" : "DOWN";

      const confidenceEstimate = Math.min(85, 50 + Math.abs(x.score) * 7);

      return {
        timeframe: item.timeframe,
        nextTwo: [
          { direction, confidence: confidenceEstimate },
          { direction, confidence: Math.max(50, confidenceEstimate - 5) }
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
    res.status(502).json({
      error: error.message || "Market data request failed"
    });
  }
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, "0.0.0.0", () => {
  console.log(`GPT Trade Pro running on port ${PORT}`);
});
