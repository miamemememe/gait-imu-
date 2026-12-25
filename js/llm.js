import { $, setText } from "./dom.js";
import { state } from "./state.js";
import { THRESHOLDS, NORM_DB_VERSION, LLM_POOL_CONFIG } from "./config.js";
import { CLINICAL_NORMS, resolveAgeGroupKey, evaluateClinicalCriteria } from "./gaitCore.js";
import { subscribeRoomTopic } from "./imu.js";

export { NORM_DB_VERSION, CLINICAL_NORMS };

/** 圓頭語言開關：未勾選(左)=粵語 zh-HK（默認），勾選(右)=普通話 zh-CN */
export function getVoiceLang() {
  return $("langSwitchInput")?.checked ? "zh-CN" : "zh-HK";
}

let lastSpokenText = "";
let lastSpokenMs = 0;

export function speakGuidance(text, force = false) {
  const voiceToggle = $("voiceEnableCheck");
  if (voiceToggle && !voiceToggle.checked) return;
  if (!("speechSynthesis" in window)) return;

  const now = performance.now();
  if (!force && text === lastSpokenText && now - lastSpokenMs < 5500) return;

  lastSpokenText = text;
  lastSpokenMs = now;

  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = getVoiceLang();
  u.rate = 0.92;
  window.speechSynthesis.speak(u);
}

export function resetLlmPanel(msg = "等待本次走動採樣完成…") {
  const badgeEl = $("adviceBadge");
  const boxEl = $("chineseAdviceBox");
  const lightEl = $("e_trafficLight");
  if (badgeEl) {
    badgeEl.textContent = "等待本輪評估…";
    badgeEl.className = "card-sub";
  }
  if (boxEl) {
    boxEl.innerHTML = `<span style="color:var(--text-muted);">${msg}</span>`;
  }
  const shortEl = $("e_aiShortSummary");
  if (shortEl) shortEl.textContent = msg;
  if (lightEl) {
    lightEl.className = "traffic-light light-idle";
    lightEl.textContent = "⏳ 等待本輪步態採樣完成…";
  }
}

function generateRoomId() {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const buf = new Uint8Array(8);
  crypto.getRandomValues(buf);
  let out = "";
  for (const b of buf) out += alphabet[b % alphabet.length];
  return out;
}

function renderQrToCanvas(text, canvas) {
  if (!canvas || typeof window.qrcode !== "function") return;
  const qr = window.qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const cells = qr.getModuleCount();
  const size = canvas.width;
  const cell = Math.max(1, Math.floor(size / (cells + 2)));
  const offset = Math.floor((size - cell * cells) / 2);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = "#0C4A6E";
  for (let r = 0; r < cells; r++) {
    for (let c = 0; c < cells; c++) {
      if (qr.isDark(r, c)) ctx.fillRect(offset + c * cell, offset + r * cell, cell, cell);
    }
  }
}

export async function initWirelessQrCode() {
  const urlRoom = (() => {
    try { return new URLSearchParams(location.search).get("room"); }
    catch { return null; }
  })();

  let cachedInfo;
  async function fetchNetworkInfo() {
    if (cachedInfo !== undefined) return cachedInfo;
    if (location.protocol === "file:" || location.hostname.endsWith("github.io")) {
      cachedInfo = null;
      return null;
    }
    try {
      const res = await fetch("/api/network-info", { cache: "no-store" });
      const ct = res.headers.get("content-type") || "";
      cachedInfo = res.ok && ct.includes("application/json") ? await res.json() : null;
    } catch {
      cachedInfo = null;
    }
    return cachedInfo;
  }

  async function buildTargetUrl(room) {
    const info = await fetchNetworkInfo();
    if (info && info.httpsUrl) {
      const u = new URL(info.httpsUrl);
      u.pathname = "/m";
      u.search = `?room=${encodeURIComponent(room)}`;
      return u.toString();
    }
    const dir = location.pathname.replace(/\/[^/]*$/, "/");
    return `${location.origin}${dir}imu.html?room=${encodeURIComponent(room)}`;
  }

  async function applyRoom(room) {
    state.sessionRoom = room;
    setText("roomCodeText", room);
    const targetUrl = await buildTargetUrl(room);
    const linkEl = $("wirelessUrlLink");
    if (linkEl) {
      linkEl.href = targetUrl;
      linkEl.textContent = targetUrl;
    }
    renderQrToCanvas(targetUrl, $("wirelessQrCanvas"));
    subscribeRoomTopic(room);
  }

  const initialRoom = (urlRoom && urlRoom.trim()) || generateRoomId();
  await applyRoom(initialRoom);

  $("btnNewRoom")?.addEventListener("click", () => applyRoom(generateRoomId()));
}

export function evaluateClinicalNorms(m) {
  return evaluateClinicalCriteria(m, m.ageGroup || "middle_elder", {
    imuConnected: Boolean(state.imuConnected),
    wearPos: state.latestImu?.wearPos || "waist_center",
    r1r2Ratio: m.steadyImuR1R2 ?? state.latestImu?.r1r2Ratio ?? 1,
    twistAsymPct: m.steadyImuTwist ?? state.latestImu?.twistAsymPct ?? 0
  });
}

export function renderClinicalBaseline(cb) {
  const el = $("clinicalNormBox");
  if (!el) return;
  const cls = cb.riskPoints >= 2 ? "fail" : cb.riskPoints === 1 ? "warn-text" : "pass";
  const viewName = cb.viewMode === "FRONT" ? "正面" : cb.viewMode === "OBLIQUE" ? "斜側" : "正側";
  el.innerHTML = `
    <div style="display:flex; justify-content:space-between; margin-bottom:4px;">
      <b>${cb.normLabel}（${viewName}）</b>
      <span class="${cls}">${cb.riskLevel}</span>
    </div>
    ${cb.html}
  `;
}

// ======================== 類 HiRAG 4 密匙輪詢故障切換 ========================

function sanitizeApiKey(raw) {
  return String(raw || "")
    .replace(/^Bearer\s+/i, "")
    .replace(/[^\x21-\x7E]/g, "")
    .trim();
}

function getConfiguredKeys() {
  const list = Array.isArray(LLM_POOL_CONFIG?.apiKeys) ? LLM_POOL_CONFIG.apiKeys : [];
  return list
    .map(sanitizeApiKey)
    .filter((k) => k && !/^YOUR_/i.test(k));
}

function getEndpointUrl() {
  if (LLM_POOL_CONFIG?.apiUrl) return LLM_POOL_CONFIG.apiUrl.trim();
  const base = String(LLM_POOL_CONFIG?.baseUrl || "").trim().replace(/\/+$/, "");
  return base ? `${base}/chat/completions` : "";
}

let activeKeyCursor = 0;

export function isLocalOnlyMode() {
  return Boolean(LLM_POOL_CONFIG?.forceLocalFallback || $("llmLocalOnlyCheck")?.checked);
}

function classifyFetchError(err) {
  const msg = String(err?.message || err || "");
  if (err?.name === "AbortError" || /abort/i.test(msg)) return "請求超時（請檢查網絡或調大 timeoutMs）";
  if (/failed to fetch|networkerror|load failed/i.test(msg)) {
    return "瀏覽器請求被阻斷（多數為目標 API 不支援前端 CORS 跨域，或無網絡）";
  }
  return msg || "未知錯誤";
}

function showDiagMessage(text, isOk = false) {
  const box = $("llmDiagBox");
  if (!box) return;
  box.style.display = "block";
  box.style.background = isOk ? "#ECFDF5" : "#FFFBEB";
  box.style.borderColor = isOk ? "#10B981" : "#F59E0B";
  box.style.color = isOk ? "#065F46" : "#78350F";
  box.textContent = text;
}

/**
 * 一鍵測試 LLM 密匙池連通性，將每把密匙的耗時或真實報錯直接顯示在介面上
 */
export async function testLlmConnection() {
  const endpoint = getEndpointUrl();
  const model = LLM_POOL_CONFIG?.model || "agnes-2.5-flash";
  const keys = getConfiguredKeys();

  if (isLocalOnlyMode()) {
    showDiagMessage("⚡ 當前已勾選「僅用本地規則」，已跳過遠程測試。取消勾選即可測試遠程 API。", true);
    return;
  }
  if (!endpoint) {
    showDiagMessage("❌ 未配置接口地址（js/config.js -> LLM_POOL_CONFIG.apiUrl）");
    return;
  }
  if (keys.length === 0) {
    showDiagMessage("❌ 尚未填入有效密匙：js/config.js 中的 apiKeys 仍為佔位符（YOUR_...），請替換為真實 sk- 密匙。");
    return;
  }

  showDiagMessage(`🧪 正在逐一測試 ${keys.length} 把密匙 → ${endpoint} (${model})…`);
  const lines = [`接口：${endpoint} · 模型：${model}`];
  let anyOk = false;

  for (let i = 0; i < keys.length; i++) {
    const t0 = performance.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), LLM_POOL_CONFIG.timeoutMs || 8000);
    try {
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${keys[i]}`
        },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: "請只回覆OK" }],
          temperature: 0
        }),
        signal: ctrl.signal
      });
      clearTimeout(timer);
      const ms = Math.round(performance.now() - t0);
      if (!resp.ok) {
        const txt = await resp.text().catch(() => "");
        lines.push(`• 密匙 #${i + 1}：❌ HTTP ${resp.status} (${ms}ms) ${txt.slice(0, 90)}`);
      } else {
        const data = await resp.json();
        const reply = data?.choices?.[0]?.message?.content?.trim() || "(空)";
        lines.push(`• 密匙 #${i + 1}：✅ 連通成功 (${ms}ms) · 回覆「${reply.slice(0, 24)}」`);
        anyOk = true;
      }
    } catch (err) {
      clearTimeout(timer);
      const ms = Math.round(performance.now() - t0);
      lines.push(`• 密匙 #${i + 1}：❌ ${classifyFetchError(err)} (${ms}ms)`);
    }
  }

  if (!anyOk) {
    lines.push("💡 建議：若提示 CORS 跨域阻斷或超時，可勾選「⚡ 僅用本地規則」秒出本地臨床規則報告。");
  }
  showDiagMessage(lines.join("\n"), anyOk);
}

/**
 * 依序輪詢密匙池：無反應、超時或 401/403/429/5xx 自動切換下一把
 * 若接口不支援 response_format: json_object（返回 400/422），自動以純文字 JSON 提示重試同一密匙
 */
async function callLlmPool(messages, { expectJson = false } = {}) {
  const endpoint = getEndpointUrl();
  if (!LLM_POOL_CONFIG?.enabled || !endpoint) {
    throw new Error("LLM 密匙池未啟用或缺少接口地址");
  }
  const keys = getConfiguredKeys();
  if (keys.length === 0) {
    throw new Error("未配置有效密匙（請在 js/config.js 的 apiKeys 填入 sk- 密匙）");
  }

  const doRequest = async (key, useResponseFormat) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), LLM_POOL_CONFIG.timeoutMs || 25000);
    try {
      const body = {
        model: LLM_POOL_CONFIG.model || "agnes-2.5-flash",
        messages,
        temperature: LLM_POOL_CONFIG.temperature ?? 0.25,
        max_tokens: 650
      };
      if (useResponseFormat && LLM_POOL_CONFIG?.useResponseFormat === true) {
        body.response_format = { type: "json_object" };
      }
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${key}`
        },
        body: JSON.stringify(body),
        signal: ctrl.signal
      });
      clearTimeout(timer);
      return resp;
    } catch (err) {
      clearTimeout(timer);
      throw err;
    }
  };

  let lastErr = null;
  for (let attempt = 0; attempt < keys.length; attempt++) {
    const idx = (activeKeyCursor + attempt) % keys.length;
    const key = keys[idx];
    try {
      let resp = await doRequest(key, expectJson);
      if (!resp.ok && expectJson && (resp.status === 400 || resp.status === 422)) {
        // 兼容不支援 response_format 的 OpenAI 網關
        resp = await doRequest(key, false);
      }
      if (!resp.ok) {
        const errSnippet = await resp.text().catch(() => "");
        throw new Error(`HTTP ${resp.status}${errSnippet ? `: ${errSnippet.slice(0, 120)}` : ""}`);
      }
      const data = await resp.json();
      const content = data?.choices?.[0]?.message?.content?.trim();
      if (!content) throw new Error("空回覆");

      // 成功後記住當前健康密匙，下次優先使用
      activeKeyCursor = idx;
      return { content, keySlot: idx + 1 };
    } catch (err) {
      lastErr = err;
      console.warn(`[llm] 密匙 #${idx + 1} 失敗，自動切換下一把:`, err?.message || err);
    }
  }
  throw lastErr || new Error("全部密匙均無回應");
}

function parseJsonLoose(text) {
  const cleaned = String(text || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/i, "")
    .trim();
  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");
  const slice = first >= 0 && last > first ? cleaned.slice(first, last + 1) : cleaned;
  return JSON.parse(slice);
}

/**
 * 默認模式：讓 LLM 先診斷異常數據/視角偽影，再綜合參考閾值審校並可調整最終結論
 */
function buildDiagnosticAuditPrompt(telemetry, cb) {
  const isHk = telemetry.lang === "zh-HK";
  const langRule = isHk
    ? "請使用親切自然的香港粵語口語撰寫 voiceScript，其餘欄位用簡潔繁體中文。"
    : "請使用親切自然的普通話撰寫 voiceScript，其餘欄位用簡潔中文。";

  const sys = [
    "你是步態防跌評估審校專家。請先排查異常數據/視角遮擋偽影，再綜合參考閾值審校並可調整最終結論（特別留意單側搖擺 unilateralSwaySide 與左右偏載）。",
    langRule,
    "請直接只輸出簡潔 JSON（勿加多餘解釋）：{\"riskLevel\":\"低風險|輕度關注|高風險預警|建議重測\",\"adjustedFromRule\":false,\"anomalyFlags\":[\"可能異常項，無則空陣列\"],\"clinicalGuess\":\"1句推測與判斷\",\"summary\":\"1句結論\",\"biomechanicalAnalysis\":\"1-2句解析\",\"rehabAdvice\":\"1-2句建議\",\"voiceScript\":\"1-2句語音稿\"}"
  ].join("\n");

  const compactData = {
    age: cb.normLabel,
    view: telemetry.viewMode,
    rule: cb.riskLevel,
    pts: cb.riskPoints,
    rom: [telemetry.romL, telemetry.romR],
    si: telemetry.si,
    lift: [telemetry.liftAngleL, telemetry.liftAngleR, telemetry.liftSi],
    sway: { max: telemetry.trunkDeg, L: telemetry.swayLeftPeak, R: telemetry.swayRightPeak, bias: telemetry.swayBiasDeg, side: telemetry.unilateralSwaySide },
    crouch: telemetry.crouchDetected ? [telemetry.crouchDeltaL, telemetry.crouchDeltaR] : false,
    cadence: telemetry.cadenceSpm,
    occl: [telemetry.occludedPctL, telemetry.occludedPctR],
    vis: telemetry.avgVis,
    imu: telemetry.imuConnected ? { pos: telemetry.wearPos, si: telemetry.imuSiPct, twist: telemetry.twistAsymPct } : null
  };
  const user = JSON.stringify(compactData);

  return [
    { role: "system", content: sys },
    { role: "user", content: user }
  ];
}

function buildLocalFallback(t, cb, timeStr) {
  const isHk = t.lang === "zh-HK";
  if (t.dropRatePct > 25 || t.avgVis < 0.45 || (t.occludedPctL || 0) > 65 || (t.occludedPctR || 0) > 65) {
    return {
      riskLevel: "建議重測",
      adjustedFromRule: false,
      anomalyFlags: ["畫面遮擋過多或可見度不足"],
      source: `本地規則 · ${timeStr}`,
      summary: `[${timeStr}] 畫面遮擋偏多（遮擋 L ${t.occludedPctL ?? 0}% / R ${t.occludedPctR ?? 0}%），建議轉至 40° 斜側面重測。`,
      biomechanicalAnalysis: "請保持頭頂至雙腳完整入畫，避免純側面雙腿重疊。",
      rehabAdvice: "調整鏡頭位置並保持光線充足後重新走動 12 秒。",
      voiceScript: isHk ? "頭先畫面有遮擋睇唔清雙腳，麻煩轉少少角度企穩再試一次。" : "剛才畫面有遮擋看不清雙腳，請轉個斜側角度站穩再重測一次。"
    };
  }
  if (cb.crouchDetected && cb.riskPoints === 1) {
    return {
      riskLevel: "輕度關注",
      adjustedFromRule: false,
      anomalyFlags: [],
      source: `本地規則 · ${timeStr}`,
      summary: `[${timeStr}] 左右步伐一致（SI ${t.si}%），呈輕度對稱微蹲/屈膝步態。`,
      biomechanicalAnalysis: `左/右膝活動度 ${t.romL}° / ${t.romR}°，左右對稱；支撐期屈膝基線抬升 +${cb.crouchDeltaAvg}°，步頻 ${t.cadenceSpm} 步/分。`,
      rehabAdvice: "步伐對稱度良好，建議日常練習站立伸膝與下肢肌力，行路時自然抬頭挺胸。",
      voiceScript: isHk
        ? "今次左右腳步伐好均勻，不過膝頭哥有少少微彎，平時記得挺直身板做下伸腳練習。"
        : "這次左右腳步伐很均勻，但膝蓋略微彎曲，平時注意抬頭挺胸、自然伸直雙腿會更穩健。"
    };
  }
  const high = cb.riskPoints >= 2;
  const swayHigh = t.trunkDeg > (CLINICAL_NORMS[resolveAgeGroupKey(t.ageGroup)]?.swayCutOff ?? 9.5);
  const voiceHigh = swayHigh
    ? (isHk ? "今次行路身體搖擺比較大，平時記住慢行扶穩，建議做下平衡練習。" : "這次走路身體搖擺較大，平時請慢行扶穩，建議加強平衡訓練。")
    : (isHk ? `今次發現${t.weakerSide}活動偏弱，行路請扶穩，建議搵物理治療師睇下。` : `這次檢測發現${t.weakerSide}活動偏弱，走路請扶穩，建議諮詢治療師。`);
  return {
    riskLevel: high ? "高風險預警" : cb.riskPoints === 1 ? "輕度關注" : "低風險",
    adjustedFromRule: false,
    anomalyFlags: [],
    source: `本地規則 · ${timeStr}`,
    summary: `[${timeStr}] ${cb.riskLevel}（SI ${t.si}%，軀幹搖擺 ${t.trunkDeg}°）。`,
    biomechanicalAnalysis: `左/右膝活動度 ${t.romL}° / ${t.romR}°，離地角 ${t.liftAngleL}° / ${t.liftAngleR}°，軀幹擺幅 ${t.trunkDeg}°，步頻 ${t.cadenceSpm} 步/分。`,
    rehabAdvice: high
      ? "建議日常使用穩固扶手，居家練習扶椅坐站與核心平衡訓練，並預約物理治療師評估。"
      : "目前步態節律與平衡穩健，建議保持每日適量平地散步並定期複測。",
    voiceScript: high
      ? voiceHigh
      : (isHk ? "今次行路節奏同平衡都幾好，繼續保持每日適量散步就得啦。" : "這次走路節奏和平衡不錯，繼續保持每天適量散步就好。")
  };
}

export async function triggerLlmGaitAnalysis(metricsSnapshot) {
  const badgeEl = $("adviceBadge");
  const boxEl = $("chineseAdviceBox");
  const lightEl = $("e_trafficLight");
  const ageGroup = resolveAgeGroupKey($("ageGroupSelect")?.value || "middle_elder");
  const lang = getVoiceLang();
  const viewMode = metricsSnapshot.viewMode || state.viewMode || "OBLIQUE";
  const timeStr = new Date().toTimeString().slice(0, 8);

  const cb = evaluateClinicalNorms({
    ageGroup,
    viewMode,
    romL: metricsSnapshot.romL || 0,
    romR: metricsSnapshot.romR || 0,
    liftAngleL: metricsSnapshot.liftAngleL || 0,
    liftAngleR: metricsSnapshot.liftAngleR || 0,
    soleRomL: metricsSnapshot.soleRomL || 0,
    soleRomR: metricsSnapshot.soleRomR || 0,
    liftSi: metricsSnapshot.liftSi || 0,
    weakerLiftSide: metricsSnapshot.weakerLiftSide || "右腿",
    si: metricsSnapshot.si || 0,
    trunkDeg: metricsSnapshot.trunkDeg || 0,
    swayBiasDeg: metricsSnapshot.swayBiasDeg ?? 0,
    swayLeftPeak: metricsSnapshot.swayLeftPeak ?? 0,
    swayRightPeak: metricsSnapshot.swayRightPeak ?? 0,
    unilateralSwaySide: metricsSnapshot.unilateralSwaySide || "對稱",
    crouchDetected: metricsSnapshot.crouchDetected,
    crouchDeltaL: metricsSnapshot.crouchDeltaL,
    crouchDeltaR: metricsSnapshot.crouchDeltaR,
    stanceMinL: metricsSnapshot.stanceMinL,
    stanceMinR: metricsSnapshot.stanceMinR,
    steadyImuR1R2: metricsSnapshot.steadyImuR1R2,
    steadyImuTwist: metricsSnapshot.steadyImuTwist,
    occludedPctL: metricsSnapshot.occludedPctL,
    occludedPctR: metricsSnapshot.occludedPctR
  });
  renderClinicalBaseline(cb);

  const localOnly = isLocalOnlyMode();
  if (badgeEl) {
    badgeEl.textContent = localOnly ? "⚡ 正在生成本地臨床規則報告…" : "AI 正在審校數據異常值…";
    badgeEl.className = "card-sub warn-text";
  }
  if (boxEl && !localOnly) {
    boxEl.innerHTML = `<span style="color:var(--text-muted);">⏳ 正在請求遠程 AI 審校數據異常值（若超時或失敗將自動降級本地規則）…</span>`;
  }
  const shortElPre = $("e_aiShortSummary");
  if (shortElPre && !localOnly) {
    shortElPre.textContent = "⏳ AI 正在審校數據異常值…";
  }

  const telemetry = {
    evaluatedAt: timeStr,
    ageGroup,
    viewMode,
    normLabel: cb.normLabel,
    riskPoints: cb.riskPoints,
    zScores: cb.zScores,
    weakerSide: cb.weakerSide,
    weakerLiftSide: cb.weakerLiftSide,
    liftAngleL: Number((metricsSnapshot.liftAngleL || 0).toFixed(1)),
    liftAngleR: Number((metricsSnapshot.liftAngleR || 0).toFixed(1)),
    soleRomL: Number((metricsSnapshot.soleRomL || 0).toFixed(1)),
    soleRomR: Number((metricsSnapshot.soleRomR || 0).toFixed(1)),
    liftSi: Number((metricsSnapshot.liftSi || 0).toFixed(1)),
    crouchDetected: Boolean(metricsSnapshot.crouchDetected),
    crouchDeltaL: metricsSnapshot.crouchDeltaL ?? 0,
    crouchDeltaR: metricsSnapshot.crouchDeltaR ?? 0,
    stanceMinL: metricsSnapshot.stanceMinL ?? 0,
    stanceMinR: metricsSnapshot.stanceMinR ?? 0,
    kneeBaseL: metricsSnapshot.kneeBaseL ?? 0,
    kneeBaseR: metricsSnapshot.kneeBaseR ?? 0,
    occludedPctL: metricsSnapshot.occludedPctL ?? 0,
    occludedPctR: metricsSnapshot.occludedPctR ?? 0,
    lang,
    elapsedSec: Number((metricsSnapshot.elapsedSec || state.tugFinalSec || 0).toFixed(1)),
    totalSteps: metricsSnapshot.totalSteps ?? state.stepEvents.length,
    romL: Number((metricsSnapshot.romL || 0).toFixed(1)),
    romR: Number((metricsSnapshot.romR || 0).toFixed(1)),
    si: Number((metricsSnapshot.si || 0).toFixed(1)),
    trunkDeg: Number((metricsSnapshot.trunkDeg || 0).toFixed(1)),
    swayBiasDeg: Number((metricsSnapshot.swayBiasDeg || 0).toFixed(1)),
    swayLeftPeak: Number((metricsSnapshot.swayLeftPeak || 0).toFixed(1)),
    swayRightPeak: Number((metricsSnapshot.swayRightPeak || 0).toFixed(1)),
    unilateralSwaySide: metricsSnapshot.unilateralSwaySide || "對稱",
    cadenceSpm: metricsSnapshot.steadyImuCadence || state.fusedCadenceSpm || state.latestImu?.cadenceSpm || 0,
    wearPos: state.latestImu?.wearPos || "waist_center",
    imuSiPct: metricsSnapshot.steadyImuSi ?? (state.imuConnected ? (state.latestImu?.imuSiPct || 0) : null),
    r1r2Ratio: metricsSnapshot.steadyImuR1R2 ?? (state.imuConnected ? (state.latestImu?.r1r2Ratio ?? 1.0) : null),
    twistAsymPct: metricsSnapshot.steadyImuTwist ?? (state.imuConnected ? (state.latestImu?.twistAsymPct || 0) : null),
    tremorRms: state.imuConnected ? (state.latestImu?.tremorRms || 0) : null,
    imuConnected: Boolean(state.imuConnected),
    dropRatePct: Number((state.dropRatePct || 0).toFixed(1)),
    avgVis: Number((state.avgVis || 0).toFixed(2))
  };
  state.lastTelemetry = telemetry;

  let r;
  let fallbackReason = "";
  if (localOnly) {
    r = buildLocalFallback(telemetry, cb, timeStr);
    r.source = `本地規則模式 · ${timeStr}`;
    showDiagMessage("⚡ 已使用本地臨床規則即時生成報告（未呼叫遠程 API）。", true);
  } else {
    // 1. 優先走瀏覽器直連密匙輪詢池
    try {
      const msgs = buildDiagnosticAuditPrompt(telemetry, cb);
      const { content, keySlot } = await callLlmPool(msgs, { expectJson: true });
      const parsed = parseJsonLoose(content);
      r = {
        riskLevel: parsed.riskLevel || cb.riskLevel,
        adjustedFromRule: Boolean(parsed.adjustedFromRule),
        anomalyFlags: Array.isArray(parsed.anomalyFlags) ? parsed.anomalyFlags : [],
        clinicalGuess: parsed.clinicalGuess || "",
        source: `AI 審校 (通道#${keySlot}) · ${timeStr}`,
        summary: parsed.summary || cb.riskLevel,
        biomechanicalAnalysis: parsed.biomechanicalAnalysis || "",
        rehabAdvice: parsed.rehabAdvice || "",
        voiceScript: parsed.voiceScript || ""
      };
      showDiagMessage(`✅ 遠程 AI 審校成功（通道 #${keySlot} · ${LLM_POOL_CONFIG.model}）`, true);
    } catch (poolErr) {
      fallbackReason = classifyFetchError(poolErr);
      // 2. 快速嘗試本地後端 /api/llm-analyze（最多 1.5 秒，避免在純靜態頁卡頓）
      if (!location.hostname.endsWith("github.io") && location.protocol !== "file:") {
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 1500);
          const resp = await fetch("/api/llm-analyze", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ telemetry, rulePreliminary: cb }),
            signal: ctrl.signal
          });
          clearTimeout(timer);
          if (resp.ok) {
            const data = await resp.json();
            if (data.ok && data.result) r = data.result;
          }
        } catch {}
      }
      if (!r) {
        r = buildLocalFallback(telemetry, cb, timeStr);
        r.source = `本地規則降級 · ${timeStr}`;
        showDiagMessage(`⚠ 遠程 AI 失敗，已自動降級本地規則\n原因：${fallbackReason}\n可點「🧪 測試 LLM 連通」查看詳情，或勾選「⚡ 僅用本地規則」跳過等待。`, false);
      }
    }
  }

  const isHigh = String(r.riskLevel).includes("高");
  const isMid = String(r.riskLevel).includes("中") || String(r.riskLevel).includes("輕度") || String(r.riskLevel).includes("微蹲");
  const isLowQual = String(r.riskLevel).includes("不足") || String(r.riskLevel).includes("重測");

  if (badgeEl) {
    badgeEl.textContent = `${r.riskLevel}${r.adjustedFromRule ? " (AI已校偏)" : ""} · ${r.source}`;
    badgeEl.className = `card-sub ${isHigh ? "fail" : isLowQual || isMid ? "warn-text" : "pass"}`;
  }
  if (lightEl) {
    if (isLowQual) {
      lightEl.className = "traffic-light light-warn";
      lightEl.textContent = `🟡 建議重測（${timeStr}）：檢測到畫面異常值，請調整站位重測`;
    } else if (isHigh) {
      lightEl.className = "traffic-light light-red";
      lightEl.textContent = `🔴 紅燈提醒（${timeStr}）：發現步態異常，建議防跌干預`;
    } else if (isMid) {
      lightEl.className = "traffic-light light-warn";
      lightEl.textContent = `🟡 黃燈關注（${timeStr}）：輕微偏離，建議加強練習`;
    } else {
      lightEl.className = "traffic-light light-green";
      lightEl.textContent = `🟢 綠燈良好（${timeStr}）：步態節奏與平衡穩健`;
    }
  }
  if (boxEl) {
    const anomalyHtml = r.anomalyFlags && r.anomalyFlags.length
      ? `<div style="margin-bottom:4px; color:#B45309;"><b>可能異常數據：</b>${r.anomalyFlags.join("；")}</div>`
      : "";
    const guessHtml = r.clinicalGuess
      ? `<div style="margin-bottom:4px; color:#0C4A6E;"><b>AI 推測與判斷：</b>${r.clinicalGuess}</div>`
      : "";
    boxEl.innerHTML = `
      <div style="font-size:14.5px; font-weight:800; color:${isHigh ? "var(--danger)" : "var(--primary-deep)"}; margin-bottom:5px;">
        【結論】${r.summary}
      </div>
      ${anomalyHtml}
      ${guessHtml}
      <div style="margin-bottom:4px;"><b>解析：</b>${r.biomechanicalAnalysis}</div>
      <div style="margin-bottom:4px;"><b>建議：</b>${r.rehabAdvice}</div>
      <div style="font-size:11.5px; color:var(--text-muted);">語音：「${r.voiceScript}」</div>
    `;
  }
  const shortEl = $("e_aiShortSummary");
  if (shortEl) shortEl.textContent = r.summary || r.riskLevel;
  // 報告出結果後，操作步驟 1–4 全部變綠（綠到第四步）
  for (let i = 1; i <= 4; i++) {
    const stepEl = $(`stepCard_${i}`);
    if (!stepEl) continue;
    stepEl.classList.remove("active", "done", "step-active");
    stepEl.classList.add("step-done");
  }
  if (r.voiceScript) {
    setTimeout(() => speakGuidance(r.voiceScript, true), 1200);
  }
}

function appendChatBubble(role, text) {
  const box = $("chatMessages");
  if (!box) return;
  const div = document.createElement("div");
  div.className = `chat-msg ${role === "user" ? "chat-user" : "chat-ai"}`;
  div.textContent = text;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

export async function sendGaitChatMessage(rawText) {
  const input = $("chatInput");
  const q = (rawText ?? input?.value ?? "").trim();
  if (!q) return;
  if (input) input.value = "";

  appendChatBubble("user", q);
  state.chatHistory.push({ role: "user", content: q });
  if (state.chatHistory.length > 10) state.chatHistory.shift();

  const lang = getVoiceLang();
  const telemetry = state.lastTelemetry || state.lastMetrics || null;
  let reply = "";

  const buildLocalChatReply = () => {
    const isHk = lang === "zh-HK";
    if (!telemetry) {
      return isHk
        ? "【本地規則回覆】暫時未有本輪步態數據，請先完成一次走動採樣或導入視頻，我就會按你的左右對稱度同搖擺幅度比建議。"
        : "【本地規則回覆】暫無本輪步態數據，請先完成一次走動採樣或導入視頻，我將結合實測指標給出針對性建議。";
    }
    const romL = Number(telemetry.romL || 0).toFixed(1);
    const romR = Number(telemetry.romR || 0).toFixed(1);
    const si = Number(telemetry.si || 0).toFixed(1);
    const sway = Number(telemetry.trunkDeg || 0).toFixed(1);
    const swayDir = telemetry.unilateralSwaySide && telemetry.unilateralSwaySide !== "對稱" ? `（偏向${telemetry.unilateralSwaySide}）` : "";
    if (/練習|訓練|屋企|在家|點做|怎麼練/.test(q)) {
      return isHk
        ? `【本地規則回覆】按今次數據（SI ${si}%、搖擺 ${sway}°${swayDir}），建議每日扶穩椅背做：1）坐站起立 10 次練大腿力；2）扶椅單腳輕微離地 5 秒練平衡；3）行路時刻意抬高腳尖避免拖步。`
        : `【本地規則回覆】結合本次數據（SI ${si}%、搖擺 ${sway}°${swayDir}），建議每天扶穩椅背練習：1）扶椅坐站 10 次強化下肢；2）單腳微抬 5 秒練核心穩定；3）步行時有意識抬腳防拖步。`;
    }
    if (/醫生|治療師|醫院|就醫|睇/.test(q)) {
      const needDoc = Number(si) > 15 || Number(sway) > 10 || Boolean(telemetry.crouchDetected);
      return needDoc
        ? (isHk
            ? `【本地規則回覆】今次左右對稱 SI ${si}%、搖擺 ${sway}°${swayDir} 偏離常模，建議帶埋呢份記錄搵物理治療師或老人科評估，行路時務必扶穩。`
            : `【本地規則回覆】本次 SI ${si}%、搖擺 ${sway}°${swayDir} 存在偏離，建議攜帶評估記錄諮詢物理治療師，日常步行注意防跌扶穩。`)
        : (isHk
            ? `【本地規則回覆】今次數據整體平穩（膝活動度 ${romL}°/${romR}°、SI ${si}%、搖擺 ${sway}°），暫時毋須緊急就醫，保持日常散步並定期複測就得。`
            : `【本地規則回覆】本次各項步態指標整體平穩（膝活動度 ${romL}°/${romR}°、SI ${si}%、搖擺 ${sway}°），暫無緊急就醫指徵，建議保持日常散步與定期複測。`);
    }
    return isHk
      ? `【本地規則回覆】今次實測左/右膝活動度 ${romL}°/${romR}°、對稱度 SI ${si}%、身體搖擺 ${sway}°${swayDir}。若數值偏高，通常與單側肌力偏弱、護痛偏載或拍攝遮擋有關，建議在 40° 斜側光線充足處複測確認。`
      : `【本地規則回覆】本次實測左/右膝活動度 ${romL}°/${romR}°、對稱度 SI ${si}%、軀幹搖擺 ${sway}°${swayDir}。若偏離常模，常見原因為單側肌力偏弱、重心偏載或鏡頭遮擋，建議 40° 斜側複測確認。`;
  };

  if (!isLocalOnlyMode()) {
    // 1. 優先直連密匙輪詢池
    try {
      const sys = `你是長者防跌與康復顧問，請用簡潔、溫暖、容易聽懂的${lang === "zh-HK" ? "香港粵語" : "普通話"}（3-5句內）回答提問，並結合以下本輪步態數據：${JSON.stringify(telemetry || {})}`;
      const msgs = [{ role: "system", content: sys }, ...state.chatHistory];
      const res = await callLlmPool(msgs, { expectJson: false });
      reply = res.content;
    } catch (chatErr) {
      showDiagMessage(`⚠ 問答已自動降級本地回覆（原因：${classifyFetchError(chatErr)}）`, false);
      // 2. 快速嘗試本地後端 /api/llm-chat（1.5 秒超時）
      if (!location.hostname.endsWith("github.io") && location.protocol !== "file:") {
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 1500);
          const resp = await fetch("/api/llm-chat", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ question: q, telemetry, history: state.chatHistory, lang }),
            signal: ctrl.signal
          });
          clearTimeout(timer);
          if (resp.ok) {
            const data = await resp.json();
            reply = data?.reply || "";
          }
        } catch {}
      }
    }
  }

  if (!reply) {
    reply = buildLocalChatReply();
  }

  appendChatBubble("ai", reply);
  state.chatHistory.push({ role: "assistant", content: reply });
  if ($("chatAutoSpeakCheck")?.checked) speakGuidance(reply, true);
}

let recognition = null;
let isListening = false;

export function toggleVoiceInput() {
  const btn = $("btnVoiceAsk");
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRec) {
    alert("當前瀏覽器不支援語音轉文字，請使用最新版 Chrome、Edge 或 Safari。");
    return;
  }
  if (isListening && recognition) {
    recognition.stop();
    return;
  }

  recognition = new SpeechRec();
  recognition.lang = getVoiceLang();
  recognition.interimResults = true;
  recognition.continuous = false;

  recognition.onstart = () => {
    isListening = true;
    if (btn) {
      btn.textContent = "⏹ 聆聽中…";
      btn.classList.add("btn-recording");
    }
  };

  recognition.onresult = (event) => {
    let transcript = "";
    for (let i = event.resultIndex; i < event.results.length; i++) {
      transcript += event.results[i][0].transcript;
    }
    const input = $("chatInput");
    if (input) input.value = transcript;
    if (event.results[event.results.length - 1].isFinal && transcript.trim()) {
      sendGaitChatMessage(transcript.trim());
    }
  };

  recognition.onend = () => {
    isListening = false;
    if (btn) {
      btn.textContent = "🎤 語音提問";
      btn.classList.remove("btn-recording");
    }
  };

  recognition.start();
}