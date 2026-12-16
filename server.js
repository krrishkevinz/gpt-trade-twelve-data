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
  "1m": "1min", "5m": "5min", "15m": "15min",
  "1h": "1h", "4h": "4h", "1D": "1day"
};
const cache = new Map();
const CACHE_MS = 55000;

function ema(values, period) {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let value = values.slice(0, period).reduce((a,b)=>a+b,0) / period;
  for (let i=period; i<values.length; i++) value = values[i] * k + value * (1-k);
  return value;
}

function rsi(values, period=14) {
  if (values.length <= period) return null;
  let gains=0, losses=0;
  for (let i=1; i<=period; i++) {
    const d=values[i]-values[i-1];
    if (d>0) gains+=d; else losses-=d;
  }
  let avgGain=gains/period, avgLoss=losses/period;
  for (let i=period+1; i<values.length; i++) {
    const d=values[i]-values[i-1];
    avgGain=(avgGain*(period-1)+Math.max(d,0))/period;
    avgLoss=(avgLoss*(period-1)+Math.max(-d,0))/period;
  }
  if (avgLoss===0) return 100;
  return 100 - 100/(1+avgGain/avgLoss);
}

function analyzeCandles(values, timeframe) {
  if (!values || values.length < 205) {
    return { timeframe, valid:false, reason:"At least 205 candles are required for EMA 200" };
  }
  const c=values.map(x=>({
    open:+x.open, high:+x.high, low:+x.low, close:+x.close,
    datetime:x.datetime
  }));
  const closes=c.map(x=>x.close);
  const last=c.at(-1), e20=ema(closes,20), e50=ema(closes,50), e200=ema(closes,200);
  const r=rsi(closes,14), momentum=closes.at(-1)-closes.at(-6);
  const recent=c.slice(-30);
  const resistance=Math.max(...recent.map(x=>x.high));
  const support=Math.min(...recent.map(x=>x.low));
  let score=0;
  if (e20!==null && e50!==null) score += e20>e50?1:-1;
  if (e50!==null && e200!==null) score += e50>e200?1:-1;
  if (momentum>0) score++; else if (momentum<0) score--;
  if (last.close>last.open) score++; else if (last.close<last.open) score--;
  if (r>52 && r<72) score++;
  if (r<48 && r>28) score--;
  const direction=score>=2?"BUY":score<=-2?"SELL":"NEUTRAL";
  return {
    timeframe, valid:true, direction, score, rsi:+r.toFixed(1),
    ema20:e20, ema50:e50, ema200:e200,
    momentum:momentum>0?"Bullish":momentum<0?"Bearish":"Flat",
    price:last.close,
    candle:last.close>last.open?"Bullish":last.close<last.open?"Bearish":"Doji",
    support, resistance, candleTime:last.datetime
  };
}

async function getTimeSeries(symbol, interval, apiKey) {
  const cacheKey=`${symbol}|${interval}|${apiKey.slice(-5)}`;
  const cached=cache.get(cacheKey);
  if (cached && Date.now()-cached.at<CACHE_MS) return cached.values;

  const url=new URL("https://api.twelvedata.com/time_series");
  url.searchParams.set("symbol",symbol);
  url.searchParams.set("interval",interval);
  url.searchParams.set("outputsize","240");
  url.searchParams.set("order","ASC");
  url.searchParams.set("timezone","UTC");

  const response=await fetch(url, {
    headers:{ "Authorization":`apikey ${apiKey}`, "Accept":"application/json" },
    signal:AbortSignal.timeout(15000)
  });
  const data=await response.json();
  if (!response.ok || data.status==="error" || data.code) {
    const msg=data.message || `Twelve Data returned HTTP ${response.status}`;
    const err=new Error(msg);
    err.status=response.status || 502;
    throw err;
  }
  if (!Array.isArray(data.values)) throw new Error("Twelve Data returned no candle values for this symbol and interval.");
  const values=data.values.slice().reverse();
  cache.set(cacheKey,{at:Date.now(),values});
  return values;
}

app.get("/api/health", (_req,res)=>res.json({
  ok:true,service:"GPT Trade Twelve Data Signal Bot",mode:"signals-only",
  provider:"Twelve Data",intervals:Object.keys(INTERVALS)
}));

app.post("/api/analyze", async (req,res)=>{
  const symbol=String(req.body?.symbol||"").trim();
  const selected=String(req.body?.timeframe||"5m");
  const apiKey=String(req.body?.apiKey||"").trim();

  if (!apiKey || apiKey.length<8) return res.status(400).json({ok:false,error:"Add your Twelve Data API key in Settings first."});
  if (!/^[A-Za-z0-9._/-]{2,40}$/.test(symbol)) return res.status(400).json({ok:false,error:"Choose a valid Twelve Data symbol."});
  if (!INTERVALS[selected]) return res.status(400).json({ok:false,error:"Unsupported timeframe."});

  try {
    const pairs=Object.entries(INTERVALS);
    const settled=await Promise.allSettled(pairs.map(([tf,interval])=>getTimeSeries(symbol,interval,apiKey)));
    const analyses={};
    settled.forEach((result,i)=>{
      const tf=pairs[i][0];
      analyses[tf]=result.status==="fulfilled"
        ? analyzeCandles(result.value,tf)
        : {timeframe:tf,valid:false,reason:result.reason?.message||"Data unavailable"};
    });

    const valid=Object.values(analyses).filter(x=>x.valid);
    const chosen=analyses[selected];
    const buys=valid.filter(x=>x.direction==="BUY").length;
    const sells=valid.filter(x=>x.direction==="SELL").length;
    const higher=["1h","4h","1D"].map(x=>analyses[x]).filter(x=>x?.valid);
    const higherBuy=higher.filter(x=>x.direction==="BUY").length;
    const higherSell=higher.filter(x=>x.direction==="SELL").length;
    let signal="ANALYZING", confidence=0;
    if (chosen?.valid) {
      if (chosen.direction==="BUY" && higherBuy>=2 && buys>=4) signal="BUY";
      else if (chosen.direction==="SELL" && higherSell>=2 && sells>=4) signal="SELL";
      confidence=Math.round(Math.max(buys,sells)/Math.max(valid.length,1)*100);
    }
    res.json({
      ok:true,provider:"Twelve Data",symbol,timeframe:selected,signal,confidence,
      summary:{buyTimeframes:buys,sellTimeframes:sells,validTimeframes:valid.length,totalTimeframes:6},
      price:chosen?.price??null,analysis:analyses,
      support:chosen?.support??null,resistance:chosen?.resistance??null,
      updatedAt:new Date().toISOString(),
      note:signal==="ANALYZING"
        ?"Timeframes do not agree strongly enough. Wait for a confirmed setup."
        :"Technical signal only. It is not a guarantee or a trade instruction."
    });
  } catch(e) {
    const status=e.status===401||e.status===403||e.status===429?e.status:502;
    res.status(status).json({ok:false,error:e.message});
  }
});

app.listen(PORT,()=>console.log(`GPT Trade Twelve Data Signal Bot listening on ${PORT}`));
