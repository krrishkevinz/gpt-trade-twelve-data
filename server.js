
import express from "express";
import cors from "cors";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, timingSafeEqual } from "node:crypto";

const app = express();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.TWELVE_DATA_API_KEY || "";

const TIMEFRAMES = [
  "1min", "5min", "15min", "30min",
  "1h", "4h", "1day"
];

const CACHE_TTL_MS = 60000;
const MIN_REQUEST_GAP_MS = 1100;
const candleCache = new Map();
let lastProviderRequest = 0;

app.disable("x-powered-by");
app.use(cors({ origin: process.env.ALLOWED_ORIGIN || true }));
app.use(express.json({ limit: "32kb" }));
app.use(express.static(__dirname));

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

function round(value, digits = 5) {
  return Number(Number(value).toFixed(digits));
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let value = values[0];

  for (let i = 1; i < values.length; i++) {
    value = values[i] * k + value * (1 - k);
  }

  return value;
}

function rsi(values, period = 14) {
  if (values.length <= period) return 50;

  let gain = 0;
  let loss = 0;

  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }

  let avgGain = gain / period;
  let avgLoss = loss / period;

  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];

    avgGain =
      (avgGain * (period - 1) + Math.max(d, 0)) / period;

    avgLoss =
      (avgLoss * (period - 1) + Math.max(-d, 0)) / period;
  }

  if (avgLoss === 0) {
    return avgGain === 0 ? 50 : 100;
  }

  return 100 - 100 / (1 + avgGain / avgLoss);
}

function analyse(rawCandles) {
  const candles = [...rawCandles].sort(
    (a, b) => new Date(a.datetime) - new Date(b.datetime)
  );

  const close = candles.map(c => Number(c.close));
  const high = candles.map(c => Number(c.high));
  const low = candles.map(c => Number(c.low));

  if (
    close.length < 55 ||
    [...close, ...high, ...low].some(v => !Number.isFinite(v))
  ) {
    throw new Error("Not enough valid candle history (need at least 55 candles)");
  }

  const fast = ema(close, 20);
  const slow = ema(close, 50);
  const last = close.at(-1);
  const momentum = last - close.at(-6);
  const strength = rsi(close, 14);

  const trs = [];

  for (let i = Math.max(1, candles.length - 14); i < candles.length; i++) {
    trs.push(
      Math.max(
        high[i] - low[i],
        Math.abs(high[i] - close[i - 1]),
        Math.abs(low[i] - close[i - 1])
      )
    );
  }

  const atr = trs.reduce((sum, v) => sum + v, 0) / trs.length;

  let score = 0;

  if (fast > slow) score += 2;
  else if (fast < slow) score -= 2;

  if (last > fast) score++;
  else if (last < fast) score--;

  if (momentum > 0) score += 2;
  else if (momentum < 0) score -= 2;

  if (strength >= 52 && strength < 70) score++;
  else if (strength <= 48 && strength > 30) score--;

  let direction = "MIXED";

  if (score >= 4 && strength < 75 && fast > slow && last > fast) {
    direction = "BUY";
  }

  if (score <= -4 && strength > 25 && fast < slow && last < fast) {
    direction = "SELL";
  }

  if (Math.abs(fast - slow) < atr * 0.05 || atr <= 0) {
    direction = "MIXED";
  }

  const recentHigh = Math.max(...high.slice(-20));
  const recentLow = Math.min(...low.slice(-20));

  return {
    direction,
    score,
    last,
    fast,
    slow,
    momentum,
    rsi: strength,
    atr,
    recentHigh,
    recentLow
  };
}

async function getCandles(symbol, interval, apiKey) {
  const keyHash = createHash("sha256")
    .update(apiKey)
    .digest("hex")
    .slice(0, 12);

  const cacheKey = `${keyHash}:${symbol}:${interval}`;
  const cached = candleCache.get(cacheKey);

  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.values;
  }

  const waitMs = Math.max(
    0,
    MIN_REQUEST_GAP_MS - (Date.now() - lastProviderRequest)
  );

  if (waitMs) await sleep(waitMs);

  const url = new URL("https://api.twelvedata.com/time_series");

  url.searchParams.set("symbol", symbol);
  url.searchParams.set("interval", interval);
  url.searchParams.set("outputsize", "100");
  url.searchParams.set("apikey", apiKey);

  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    15000
  );

  try {
    lastProviderRequest = Date.now();

    const response = await fetch(url, {
      signal: controller.signal
    });

    const data = await response.json();

    if (
      !response.ok ||
      data.status === "error" ||
      !Array.isArray(data.values)
    ) {
      throw new Error(
        data.message ||
        `Twelve Data could not return ${interval} candles`
      );
    }

    candleCache.set(cacheKey, {
      at: Date.now(),
      values: data.values
    });

    return data.values;
  } finally {
    clearTimeout(timeout);
  }
}

function precisionFor(price) {
  if (price >= 1000) return 2;
  if (price >= 100) return 3;
  if (price >= 1) return 5;
  return 6;
}

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.get("/api/health", (_req, res) => {
  res.json({
    status: "online",
    mode: "signals-only",
    provider: "Twelve Data",
    configured: Boolean(API_KEY)
  });
});

app.post("/api/login", (req, res) => {
  const configuredPassword = process.env.APP_PASSWORD || "";
  const supplied = String(req.body.password || "");

  if (!configuredPassword) {
    return res.status(503).json({
      error: "APP_PASSWORD is not configured in Render."
    });
  }

  const a = Buffer.from(supplied);
  const b = Buffer.from(configuredPassword);

  const ok =
    a.length === b.length &&
    timingSafeEqual(a, b);

  return ok
    ? res.json({ ok: true })
    : res.status(401).json({ error: "Incorrect password" });
});

app.use("/api", (req, res, next) => {
  if (req.path === "/health" || req.path === "/login") {
    return next();
  }

  const configuredPassword = process.env.APP_PASSWORD || "";

  if (!configuredPassword) {
    return res.status(503).json({
      error: "Set APP_PASSWORD in Render environment variables."
    });
  }

  const supplied = String(req.get("x-app-password") || "");
  const a = Buffer.from(supplied);
  const b = Buffer.from(configuredPassword);

  if (
    a.length !== b.length ||
    !timingSafeEqual(a, b)
  ) {
    return res.status(401).json({
      error: "Please unlock the app again."
    });
  }

  next();
});

app.post("/api/signal", async (req, res) => {
  try {
    const symbol = String(req.body.symbol || "").trim();

    const selected =
      req.body.timeframe ||
      req.body.interval ||
      "1h";

    const apiKey =
      API_KEY ||
      String(req.body.apiKey || req.body.apikey || "").trim();

    if (!symbol || !apiKey) {
      return res.status(400).json({
        error: "Enter a symbol and configure TWELVE_DATA_API_KEY in Render (or add your key in Settings)."
      });
    }

    if (!TIMEFRAMES.includes(selected)) {
      return res.status(400).json({
        error: "Unsupported timeframe"
      });
    }

    const results = [];

    for (const timeframe of TIMEFRAMES) {
      const candles = await getCandles(
        symbol,
        timeframe,
        apiKey
      );

      results.push({
        timeframe,
        analysis: analyse(candles)
      });
    }

    const chosen =
      results.find(x => x.timeframe === selected).analysis;

    const buys = results.filter(
      x => x.analysis.direction === "BUY"
    ).length;

    const sells = results.filter(
      x => x.analysis.direction === "SELL"
    ).length;

    const aligned =
      chosen.direction === "BUY"
        ? buys
        : chosen.direction === "SELL"
          ? sells
          : 0;

    const signal =
      aligned >= 5
        ? chosen.direction
        : "NO SETUP";

    const forecasts = results.map(x => ({
      timeframe: x.timeframe,
      direction: x.analysis.direction,
      score: x.analysis.score,
      rsi: round(x.analysis.rsi, 1)
    }));

    if (signal === "NO SETUP") {
      return res.status(200).json({
        symbol,
        signal,
        alignment: Math.round(
          Math.max(buys, sells) / TIMEFRAMES.length * 100
        ),
        message:
          `No confirmed setup: selected timeframe is ${chosen.direction}; ${buys} BUY / ${sells} SELL / ${7 - buys - sells} MIXED across 7 timeframes.`,
        forecasts
      });
    }

    const entry = chosen.last;
    const stopDistance = chosen.atr * 1.5;
    const targetDistance = chosen.atr * 3;

    const stopLoss =
      signal === "BUY"
        ? entry - stopDistance
        : entry + stopDistance;

    const takeProfit =
      signal === "BUY"
        ? entry + targetDistance
        : entry - targetDistance;

    const digits = precisionFor(entry);
    const alignment = Math.round(
      aligned / TIMEFRAMES.length * 100
    );

    res.json({
      symbol,
      signal,
      alignment,
      entry: entry.toFixed(digits),
      stopLoss: stopLoss.toFixed(digits),
      takeProfit: takeProfit.toFixed(digits),

      readings: [
        { name: "Trend", value: chosen.direction },
        {
          name: "EMA 20/50",
          value: chosen.fast > chosen.slow ? "Bullish" : "Bearish"
        },
        {
          name: "Momentum",
          value: chosen.momentum > 0 ? "Positive" : "Negative"
        },
        {
          name: "RSI 14",
          value: chosen.rsi.toFixed(1)
        },
        {
          name: "Latest close",
          value: entry.toFixed(digits)
        },
        {
          name: "Resistance / support",
          value: `${chosen.recentHigh.toFixed(digits)} / ${chosen.recentLow.toFixed(digits)}`
        },
        {
          name: "ATR 14",
          value: chosen.atr.toFixed(digits)
        },
        {
          name: "Timeframe agreement",
          value: `${aligned}/7 aligned (not a win probability)`
        }
      ],

      forecasts
    });
  } catch (error) {
    const message =
      error.name === "AbortError"
        ? "Twelve Data request timed out. Try again."
        : error.message || "Market data request failed";

    res.status(502).json({ error: message });
  }
});

app.post("/api/backtest", async (req, res) => {
  try {
    const symbol =
      String(req.body.symbol || "EUR/USD").trim();

    const interval = req.body.timeframe || "1h";

    const apiKey =
      API_KEY || String(req.body.apiKey || "").trim();

    if (!apiKey) {
      return res.status(400).json({
        error: "Configure TWELVE_DATA_API_KEY in Render or provide an API key."
      });
    }

    if (!TIMEFRAMES.includes(interval)) {
      return res.status(400).json({
        error: "Unsupported timeframe"
      });
    }

    const candles = [
      ...await getCandles(symbol, interval, apiKey)
    ].sort(
      (a, b) => new Date(a.datetime) - new Date(b.datetime)
    );

    let wins = 0;
    let losses = 0;
    let timeouts = 0;
    let trades = 0;

    for (let i = 55; i < candles.length - 20; i++) {
      const a = analyse(candles.slice(0, i + 1));

      if (a.direction === "MIXED") continue;

      const slDist = a.atr * 1.5;
      const tpDist = a.atr * 3;

      const sl =
        a.direction === "BUY"
          ? a.last - slDist
          : a.last + slDist;

      const tp =
        a.direction === "BUY"
          ? a.last + tpDist
          : a.last - tpDist;

      let outcome = "TIMEOUT";

      for (
        let j = i + 1;
        j <= Math.min(i + 20, candles.length - 1);
        j++
      ) {
        const h = Number(candles[j].high);
        const l = Number(candles[j].low);

        if (a.direction === "BUY") {
          if (l <= sl) {
            outcome = "LOSS";
            break;
          }

          if (h >= tp) {
            outcome = "WIN";
            break;
          }
        } else {
          if (h >= sl) {
            outcome = "LOSS";
            break;
          }

          if (l <= tp) {
            outcome = "WIN";
            break;
          }
        }
      }

      trades++;

      if (outcome === "WIN") wins++;
      else if (outcome === "LOSS") losses++;
      else timeouts++;
    }

    res.json({
      symbol,
      timeframe: interval,
      totalTrades: trades,
      wins,
      losses,
      timeouts,
      winRate: trades
        ? `${(wins / trades * 100).toFixed(1)}%`
        : "N/A",
      note: "Illustrative candle-based test; excludes spread, slippage, commission and live execution. Not a forecast."
    });
  } catch (error) {
    res.status(502).json({
      error: error.message || "Backtest failed"
    });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(
    `GPT Trade Twelve Data signals-only server listening on ${PORT}`
  );
});
