
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = express();
const PORT = process.env.PORT || 3000;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const INTERVALS = {
  "1m": "1min",
  "5m": "5min",
  "15m": "15min",
  "1h": "1h",
  "4h": "4h",
  "1D": "1day"
};

const cache = new Map();

function ema(values, period) {
  if (values.length < period) return null;
  const multiplier = 2 / (period + 1);
  let result = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) {
    result = (values[i] - result) * multiplier + result;
  }
  return result;
}

function rsi(values, period = 14) {
  if (values.length <= period) return null;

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
    avgGain = (avgGain * (period - 1) + Math.max(change, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-change, 0)) / period;
  }

  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

async function getCandles(symbol, interval, apiKey) {
  const cacheKey = `${symbol}_${interval}`;
  const cached = cache.get(cacheKey);

  if (cached && Date.now() - cached.time < 55000) {
    return cached.data;
  }

  const url = new URL("https://api.twelvedata.com/time_series");
  url.searchParams.set("symbol", symbol);
  url.searchParams.set("interval", interval);
  url.searchParams.set("outputsize", "240");
  url.searchParams.set("format", "JSON");

  const response = await fetch(url, {
    headers: { Authorization: `apikey ${apiKey}` }
  });

  if (!response.ok) {
    throw new Error(`Twelve Data HTTP error: ${response.status}`);
  }

  const data = await response.json();

  if (data.status === "error" || !data.values) {
    throw new Error(data.message || "No market data returned.");
  }

  const candles = data.values
    .map(c => ({
      time: c.datetime,
      open: Number(c.open),
      high: Number(c.high),
      low: Number(c.low),
      close: Number(c.close)
    }))
    .reverse();

  cache.set(cacheKey, { time: Date.now(), data: candles });
  return candles;
}

function analyseCandles(candles) {
  const closes = candles.map(c => c.close);

  if (closes.length < 205) {
    return { valid: false, reason: "Not enough candles for EMA 200" };
  }

  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const e200 = ema(closes, 200);
  const currentRSI = rsi(closes);

  const last = candles[candles.length - 1];
  const previous = candles[candles.length - 2];

  const bullish = e20 > e50 && e50 > e200;
  const bearish = e20 < e50 && e50 < e200;

  const momentum = last.close - previous.close;
  const direction = bullish && momentum > 0
    ? "BUY"
    : bearish && momentum < 0
      ? "SELL"
      : "NEUTRAL";

  const recent = candles.slice(-30);
  const support = Math.min(...recent.map(c => c.low));
  const resistance = Math.max(...recent.map(c => c.high));

  return {
    valid: true,
    direction,
    price: last.close,
    ema20: e20,
    ema50: e50,
    ema200: e200,
    rsi: currentRSI,
    momentum,
    candle: last.close > last.open ? "BULLISH" :
      last.close < last.open ? "BEARISH" : "DOJI",
    support,
    resistance,
    time: last.time
  };
}

app.get("/api/health", (req, res) => {
  res.json({ success: true, status: "online", provider: "Twelve Data" });
});

app.post("/api/analyze", async (req, res) => {
  try {
    const { apiKey, symbols, timeframes } = req.body;

    if (!apiKey || typeof apiKey !== "string") {
      return res.status(400).json({
        success: false,
        error: "Enter your Twelve Data API key."
      });
    }

    const selectedSymbols = Array.isArray(symbols) && symbols.length
      ? symbols
      : ["EUR/USD", "GBP/USD", "BTC/USD"];

    const selectedTimeframes = Array.isArray(timeframes) && timeframes.length
      ? timeframes
      : Object.keys(INTERVALS);

    const results = [];

    for (const symbol of selectedSymbols) {
      const analyses = [];

      for (const timeframe of selectedTimeframes) {
        const interval = INTERVALS[timeframe];

        if (!interval) continue;

        try {
          const candles = await getCandles(symbol, interval, apiKey);
          const analysis = analyseCandles(candles);

          analyses.push({
            timeframe,
            ...analysis
          });
        } catch (error) {
          analyses.push({
            timeframe,
            valid: false,
            reason: error.message
          });
        }
      }

      const valid = analyses.filter(a => a.valid);
      const buys = valid.filter(a => a.direction === "BUY").length;
      const sells = valid.filter(a => a.direction === "SELL").length;

      let signal = "ANALYZING";

      if (valid.length >= 4 && buys >= 4 && buys > sells) {
        signal = "BUY";
      } else if (valid.length >= 4 && sells >= 4 && sells > buys) {
        signal = "SELL";
      }

      results.push({
        symbol,
        signal,
        price: valid.length ? valid[valid.length - 1].price : null,
        buyTimeframes: buys,
        sellTimeframes: sells,
        validTimeframes: valid.length,
        timeframes: analyses
      });
    }

    res.json({
      success: true,
      provider: "Twelve Data",
      timestamp: new Date().toISOString(),
      results
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`GPT Trade server running on port ${PORT}`);
});
