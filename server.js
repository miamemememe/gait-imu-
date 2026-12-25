const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const WebSocket = require("ws");

const HTTP_PORT = 8080;
const HTTPS_PORT = 8443;
const ROOT = path.resolve(__dirname);
const IMU_FILE = "imu.html";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm"
};

function derLen(len) {
  if (len < 128) return Buffer.from([len]);
  if (len < 256) return Buffer.from([0x81, len]);
  return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
}
function derNode(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}
function generateNativeSelfSignedCert() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" });

  const serial = derNode(0x02, Buffer.from([0x01, 0x20, 0x26, 0x11, 0x03]));
  const sha256RsaAlg = Buffer.from("300d06092a864886f70d01010b0500", "hex");
  const cnAttr = Buffer.from("30143112301006035504030c09476169744c6f63616c", "hex");
  const validity = derNode(
    0x30,
    Buffer.concat([
      derNode(0x17, Buffer.from("260101000000Z")),
      derNode(0x17, Buffer.from("270101000000Z"))
    ])
  );

  const tbs = derNode(0x30, Buffer.concat([serial, sha256RsaAlg, cnAttr, validity, cnAttr, spki]));
  const sig = crypto.sign("sha256", tbs, privateKey);
  const sigBitString = derNode(0x03, Buffer.concat([Buffer.from([0x00]), sig]));
  const certDer = derNode(0x30, Buffer.concat([tbs, sha256RsaAlg, sigBitString]));
  const b64 = certDer.toString("base64").match(/.{1,64}/g).join("\n");
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
  return { key: keyPem, cert: certPem };
}

function loadTlsCredentials() {
  const keyPath = path.join(ROOT, "certs", "server.key");
  const certPath = path.join(ROOT, "certs", "server.crt");
  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    console.log("🔒 已載入 certs/ 受信 SSL 憑證");
    return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
  }
  return generateNativeSelfSignedCert();
}

function getLanIps() {
  const ips = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    if (/virtualbox|vmware|wsl|default switch|hyper-v|docker|vbox/i.test(name)) continue;
    for (const net of nets[name]) {
      if ((net.family === "IPv4" || net.family === 4) && !net.internal) {
        if (net.address.startsWith("192.168.56.")) continue;
        if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(net.address) && !net.address.startsWith("172.20.10.")) continue;
        ips.push({ name, address: net.address });
      }
    }
  }
  ips.sort((a, b) => {
    const score = (x) =>
      x.address === "192.168.137.1" ? 100 :
      x.address.startsWith("172.20.10.") ? 90 :
      x.address.startsWith("192.168.") ? 50 : 10;
    return score(b) - score(a);
  });
  return ips;
}

function buildImuUrl(ip, proto, port) {
  return `${proto}://${ip}:${port}/${IMU_FILE}`;
}

function resolveRoute(urlPath) {
  if (urlPath === "/" || urlPath === "/index.html" || urlPath === "/gait_test_bench.html") return "index.html";
  if (urlPath === "/m" || urlPath === "/imu" || urlPath === `/${IMU_FILE}` || urlPath === "/imu_sender.html") return IMU_FILE;
  return urlPath.replace(/^\/+/, "");
}

function buildServerFallback(t) {
  const ts = t?.evaluatedAt || new Date().toTimeString().slice(0, 8);
  if (!t || t.dropRatePct > 25 || t.totalSteps < 4 || t.avgVis < 0.50) {
    return {
      riskLevel: "採樣不足（建議重測）",
      source: `服務端質量門控 · ${ts}`,
      summary: `[${ts}] 本次有效步數 ${t?.totalSteps ?? 0} 步、丟幀率 ${t?.dropRatePct ?? 100}%，畫面遮擋過多，暫不做風險評級。`,
      biomechanicalAnalysis: "請確保頭頂至雙腳完整在畫面內，重新比 OK 或點擊開始走動 7 秒。",
      rehabAdvice: "調整鏡頭高度至 0.9 米並保持光線充足後重測。",
      voiceScript: "剛才畫面沒看清全身，請往後站一點，再重測一次。"
    };
  }
  const high = (t.riskPoints || 0) >= 2;
  const stiffNote = (t.liftSi || 0) > 28
    ? `檢測到${t.weakerLiftSide || "單側下肢"}抬足明顯不足（抬足不對稱 ${t.liftSi}%），提示單側僵直或拖步；`
    : "";
  const imuDesc = t.imuConnected
    ? `手機 IMU（${t.wearPos}）步頻 ${t.cadenceSpm} 步/分、R1/R2=${t.r1r2Ratio}、扭轉不對稱 ${t.twistAsymPct}%。`
    : `視覺估算步頻 ${t.cadenceSpm} 步/分（手機 IMU 未連線）。`;
  return {
    riskLevel: high ? "高風險預警" : t.riskPoints === 1 ? "中度關注" : "低風險",
    source: `服務端循證規則 · ${ts}`,
    summary: `[${ts}] ${t.normLabel || "同齡常模"}比對：${high ? "步態存在不對稱或單側抬足受限，屬防跌高風險提示" : "步態整體平穩，無明顯高風險偏離"}。`,
    biomechanicalAnalysis: `${stiffNote}左/右膝活動度 ${t.romL}° / ${t.romR}°，不對稱率 SI ${t.si}%，軀幹搖擺 ${t.trunkDeg}°；${imuDesc}`,
    rehabAdvice: high
      ? "建議日常加強居家防滑與扶手支撐，練習扶椅坐站與下肢抬腿肌力，並諮詢物理治療師進行專業步態評估。"
      : "建議保持每日 20 分鐘規律平地步行與下肢伸展，每月複測一次追蹤趨勢。",
    voiceScript: high
      ? `這次檢測發現${t.weakerLiftSide || "雙腳"}走路不太對稱，平時請慢行扶穩，建議找治療師進一步檢查。`
      : "這次走路節奏和平衡表現不錯，繼續保持每天適量散步鍛煉就好。"
  };
}

async function callUpstreamLlm(messages, jsonMode = true) {
  const llmUrl = process.env.LLM_API_URL || "http://127.0.0.1:11434/api/chat";
  const llmModel = process.env.LLM_MODEL || "qwen2.5:3b";
  const isOllama = llmUrl.includes("11434");

  const headers = { "Content-Type": "application/json" };
  if (process.env.LLM_API_KEY) headers.Authorization = `Bearer ${process.env.LLM_API_KEY}`;

  const payload = isOllama
    ? { model: llmModel, stream: false, ...(jsonMode ? { format: "json" } : {}), messages }
    : { model: llmModel, ...(jsonMode ? { response_format: { type: "json_object" } } : {}), messages };

  const resp = await fetch(llmUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(9000)
  });
  if (!resp.ok) throw new Error(`LLM HTTP ${resp.status}`);
  const data = await resp.json();
  const content = isOllama ? data?.message?.content : data?.choices?.[0]?.message?.content;
  return { content, source: isOllama ? `Ollama (${llmModel})` : `API (${llmModel})` };
}

async function runLlmAnalysis(t) {
  if (!t || t.dropRatePct > 25 || t.totalSteps < 4 || t.avgVis < 0.50) {
    return buildServerFallback(t);
  }
  const dialectHint = t.lang === "zh-HK"
    ? "voiceScript 請使用親切自然的香港粵語口語（繁體中文）"
    : "voiceScript 請使用親切自然的普通話口語（繁體中文）";

  const systemPrompt = [
    "你是社區長者步態防跌初篩輔助助手，不替代臨床醫生診斷。",
    "1. 只能依據輸入 JSON 中的真實數值分析（包含 viewMode、liftSi 抬足不對稱、r1r2Ratio 跛行比值、twistAsymPct 骨盆扭轉代償）。",
    "2. 若 viewMode 為 FRONT，膝關節 ROM 僅作參考，重點依據 liftSi、SI 與 IMU 數據判斷是否單側僵直或跛行。",
    "3. 禁止醫療診斷詞彙；" + dialectHint + "，voiceScript 50字內且不含英文縮寫。",
    "4. 必須只輸出合法 JSON，包含且僅包含 5 個字串欄位：riskLevel, summary, biomechanicalAnalysis, rehabAdvice, voiceScript。"
  ].join("\n");

  try {
    const { content, source } = await callUpstreamLlm([
      { role: "system", content: systemPrompt },
      { role: "user", content: JSON.stringify(t) }
    ], true);
    const parsed = JSON.parse(content);
    if (!parsed.summary || !parsed.voiceScript) throw new Error("JSON 欄位不完整");
    return { ...parsed, source: `${source} · ${t.evaluatedAt || ""}` };
  } catch {
    return buildServerFallback(t);
  }
}

async function runLlmChat({ question, telemetry, history = [], lang = "zh-HK" }) {
  const replyStyle = lang === "zh-HK"
    ? "請用親切易懂的香港粵語書面口語（繁體中文）簡明回答，控制在 120 字以內，方便長者與護工聽懂。"
    : "請用親切易懂的普通話（繁體中文）簡明回答，控制在 120 字以內，方便長者與護工聽懂。";

  const sys = [
    "你是社區長者步態防跌護工問答助手，不替代臨床醫生診斷。",
    replyStyle,
    "以下是本次步態實測數據（若為 null 表示尚未完成一次評估）：",
    JSON.stringify(telemetry || null)
  ].join("\n");

  const msgs = [{ role: "system", content: sys }, ...history.slice(-6)];
  if (!msgs.length || msgs.at(-1).content !== question) {
    msgs.push({ role: "user", content: question });
  }

  try {
    const { content } = await callUpstreamLlm(msgs, false);
    if (content) return content.trim();
  } catch {}

  // 離線規則問答兜底
  const q = String(question || "");
  if (q.includes("運動") || q.includes("練")) {
    return "建議每天在穩固椅背後做 2 組：1）扶椅慢速原地高抬腿各 10 次；2）扶椅踮腳尖 10 次；3）雙手扶桌坐站練習 8 次。務必防滑並有護工在旁看護。";
  }
  if (q.includes("醫生") || q.includes("嚴重")) {
    const high = (telemetry?.riskPoints || 0) >= 2;
    return high
      ? "今次初篩提示風險偏高（不對稱或單側抬足受限），建議帶長者預約物理治療師或復康科作進一步專業檢查，平時行走請用穩固扶手或助行器。"
      : "今次初篩未見明顯高風險異常，無需過度擔心，保持日常適度散步並定期複測追蹤即可；若長者近期有跌倒或疼痛史，仍建議諮詢醫生。";
  }
  if (telemetry) {
    return `根據剛才的實測數據：不對稱率 ${telemetry.si ?? 0}%、單側抬足不對稱 ${telemetry.liftSi ?? 0}%、軀幹搖擺 ${telemetry.trunkDeg ?? 0}°。若單側明顯偏低，常見於膝部僵硬、肌力不足或怕痛偏載，建議加強護持並諮詢治療師。`;
  }
  return "目前尚未完成本輪步態採樣，請先完成 7 秒自然走動評估，之後我就能結合長者的具體數據為你詳細解答。";
}

const allClients = new Set();
function broadcastToDashboard(text) {
  allClients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) client.send(text);
  });
}

function handleRequest(req, res) {
  const cleanUrl = decodeURIComponent(req.url.split("?")[0]);

  if (cleanUrl === "/api/network-info" && req.method === "GET") {
    const ips = getLanIps();
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    if (!ips.length) {
      return res.end(JSON.stringify({ error: "no_lan_ip", primaryIp: null, httpsUrl: null, httpUrl: null }));
    }
    const primaryIp = ips[0].address;
    return res.end(JSON.stringify({
      primaryIp,
      httpsUrl: buildImuUrl(primaryIp, "https", HTTPS_PORT),
      httpUrl: buildImuUrl(primaryIp, "http", HTTP_PORT)
    }));
  }

  if (cleanUrl === "/api/imu-push" && req.method === "POST") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (body) broadcastToDashboard(body);
      res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
      res.end('{"ok":true}');
    });
    return;
  }

  if (cleanUrl === "/api/llm-analyze" && req.method === "POST") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const { telemetry } = JSON.parse(body || "{}");
        const result = await runLlmAnalysis(telemetry);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  if (cleanUrl === "/api/llm-chat" && req.method === "POST") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const payload = JSON.parse(body || "{}");
        const reply = await runLlmChat(payload);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, reply }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  const relPath = resolveRoute(cleanUrl);
  const fullPath = path.resolve(ROOT, relPath);
  if (fullPath !== ROOT && !fullPath.startsWith(ROOT + path.sep)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }

  fs.readFile(fullPath, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Not found: " + relPath);
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-cache" });
    res.end(data);
  });
}

function attachWebSocketServer(srv) {
  const wss = new WebSocket.Server({ server: srv });
  wss.on("connection", (ws) => {
    allClients.add(ws);
    ws.on("message", (message) => {
      const text = message.toString();
      allClients.forEach((client) => {
        if (client !== ws && client.readyState === WebSocket.OPEN) client.send(text);
      });
    });
    ws.on("close", () => allClients.delete(ws));
    ws.on("error", () => allClients.delete(ws));
  });
}

function listenWithErrorHandling(server, port, label) {
  server.on("error", (err) => {
    console.error(`❌ [${label}] 埠號 ${port} 啟動失敗: ${err.message}`);
    process.exit(1);
  });
  server.listen(port, "0.0.0.0");
}

const httpServer = http.createServer(handleRequest);
attachWebSocketServer(httpServer);
listenWithErrorHandling(httpServer, HTTP_PORT, "HTTP");

const httpsServer = https.createServer(loadTlsCredentials(), handleRequest);
attachWebSocketServer(httpsServer);
listenWithErrorHandling(httpsServer, HTTPS_PORT, "HTTPS");

setTimeout(() => {
  const ips = getLanIps();
  console.log("====================================================================");
  console.log(`✅【本機電腦】: http://localhost:${HTTP_PORT}`);
  ips.forEach((ip) => {
    console.log(`[${ip.name}] HTTPS: https://${ip.address}:${HTTPS_PORT}/  |  手機: ${buildImuUrl(ip.address, "https", HTTPS_PORT)}`);
  });
  console.log("====================================================================");
}, 800);