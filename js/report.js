import { $, setHtml } from "./dom.js";
import { state } from "./state.js";
import { THRESHOLDS, NORM_DB_VERSION } from "./config.js";

const CORRECTION_OPTIONS = [
  "待核對",
  "✔ 系統判斷正確",
  "矯正：正常步態",
  "矯正：右腿僵直/跛行",
  "矯正：左腿僵直/跛行",
  "矯正：軀幹搖擺異常",
  "矯正：採樣干擾無效"
];

function downloadBlob(blob, filename) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

export function autoLogRoundResult(telemetry, llmResult, continuousBundle = {}) {
  const roundId = state.completedRounds.length + 1;
  const record = {
    roundId,
    evaluatedAt: telemetry.evaluatedAt || new Date().toTimeString().slice(0, 8),
    isoTime: new Date().toISOString(),
    telemetry,
    systemJudgment: {
      riskLevel: llmResult.riskLevel,
      source: llmResult.source,
      summary: llmResult.summary
    },
    correction: "待核對",
    correctionNote: "",
    rawSamples: continuousBundle.rawSamples || [],
    cleanSamples: continuousBundle.cleanSamples || [],
    imuSamples: continuousBundle.imuSamples || []
  };
  state.completedRounds.push(record);

  const isHigh = String(llmResult.riskLevel).includes("高");
  const isMid = String(llmResult.riskLevel).includes("中") || String(llmResult.riskLevel).includes("不足");
  const cls = isHigh ? "fail" : isMid ? "warn-text" : "pass";

  const tbody = $("algComparisonBody");
  if (!tbody) return;

  const tr = document.createElement("tr");
  tr.innerHTML = `
    <td><b>#${roundId}</b><br><span style="font-size:10.5px;color:#64748B;">${record.evaluatedAt}</span></td>
    <td>${(telemetry.steadySec ?? telemetry.elapsedSec ?? 0).toFixed(1)}s<br><span style="font-size:10.5px;color:#64748B;">(${record.cleanSamples.length}/${record.rawSamples.length}幀)</span></td>
    <td>${telemetry.romL.toFixed(1)}° / ${telemetry.romR.toFixed(1)}°</td>
    <td>SI ${telemetry.si.toFixed(1)}% · 抬足 ${telemetry.liftSi.toFixed(0)}%<br>搖擺 ${telemetry.trunkDeg.toFixed(1)}°</td>
    <td><span class="${cls}">${llmResult.riskLevel}</span><br><span style="font-size:10px;color:#64748B;">${llmResult.source}</span></td>
    <td>
      <select class="corr-select" data-rid="${roundId}" style="font-size:11px; padding:3px 5px; width:125px;">
        ${CORRECTION_OPTIONS.map((opt) => `<option value="${opt}">${opt}</option>`).join("")}
      </select>
    </td>
    <td>
      <button class="btn btn-ghost btn-dl-round" data-rid="${roundId}" style="font-size:11px; padding:4px 7px;">下載連續數據</button>
    </td>
  `;
  tbody.prepend(tr);

  tr.querySelector(".corr-select")?.addEventListener("change", (e) => {
    record.correction = e.target.value;
  });

  tr.querySelector(".btn-dl-round")?.addEventListener("click", () => {
    exportSingleRoundJson(record);
  });
}

function exportSingleRoundJson(record) {
  const blob = new Blob([JSON.stringify(record, null, 2)], { type: "application/json;charset=utf-8;" });
  downloadBlob(blob, `步態第${record.roundId}輪連續數據_${Date.now()}.json`);
}

export function exportAllRoundsJson() {
  if (!state.completedRounds.length) {
    alert("目前尚無已完成的評估輪次，請先完成至少一輪步態測試。");
    return;
  }
  const payload = {
    exportedAt: new Date().toISOString(),
    normDbVersion: NORM_DB_VERSION,
    totalRounds: state.completedRounds.length,
    rounds: state.completedRounds
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json;charset=utf-8;" });
  downloadBlob(blob, `步態全部輪次連續數據集_${Date.now()}.json`);
}

export function exportAllRoundsCsv() {
  if (!state.completedRounds.length) {
    alert("目前尚無已完成的評估輪次，請先完成至少一輪步態測試。");
    return;
  }
  const rows = [];
  for (const r of state.completedRounds) {
    for (const s of r.rawSamples) {
      rows.push({
        roundId: r.roundId,
        evaluatedAt: r.evaluatedAt,
        viewMode: r.telemetry.viewMode,
        systemRisk: r.systemJudgment.riskLevel,
        systemSource: r.systemJudgment.source,
        correction: r.correction,
        isSteadyCore: s.isSteadyCore ? 1 : 0,
        relMs: s.relMs,
        filtL: s.filtL,
        filtR: s.filtR,
        trunkDeg: s.trunkDeg,
        dPitch: s.dPitch,
        dRoll: s.dRoll,
        ankYL: s.ankYL,
        ankYR: s.ankYR,
        imuCad: s.imuCad,
        imuSi: s.imuSi,
        imuTwist: s.imuTwist,
        imuR1R2: s.imuR1R2
      });
    }
  }
  if (!rows.length) {
    alert("已記錄輪次中無連續幀數據。");
    return;
  }
  const headers = Object.keys(rows[0]);
  const lines = [
    headers.join(","),
    ...rows.map((row) => headers.map((k) => JSON.stringify(row[k] ?? "")).join(","))
  ];
  const blob = new Blob(["\uFEFF" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  downloadBlob(blob, `步態全部輪次連續幀_${Date.now()}.csv`);
}

export function logGroupRow(groupName) {
  const m = state.lastMetrics || { romL: 0, romR: 0, liftSi: 0, si: 0, trunkDeg: 0 };
  if (state.tugFinalSec === 0 && state.tugStartMs > 0) {
    state.tugFinalSec = (performance.now() - state.tugStartMs) / 1000;
    state.tugState = "COMPLETED";
    setHtml("a_tugState", `<span class="pass">已鎖定 · ${state.tugFinalSec.toFixed(2)} 秒</span>`);
  }
  const isRed = state.tugFinalSec >= THRESHOLDS.tugHighRiskSec || m.si > THRESHOLDS.siHighRisk || m.trunkDeg > 9.5;
  autoLogRoundResult(
    {
      evaluatedAt: new Date().toTimeString().slice(0, 8),
      elapsedSec: state.tugFinalSec,
      steadySec: state.tugFinalSec,
      viewMode: state.viewMode,
      romL: m.romL, romR: m.romR, liftSi: m.liftSi || 0, si: m.si, trunkDeg: m.trunkDeg
    },
    { riskLevel: isRed ? `紅燈高風險 (${groupName})` : `綠燈正常 (${groupName})`, source: "手動標記", summary: groupName },
    { rawSamples: [...state.walkSamples], cleanSamples: [...state.walkSamples], imuSamples: [...state.walkImuSamples] }
  );
}

export function exportReport() {
  const report = {
    評估時間: new Date().toISOString(),
    常模數據庫版本: NORM_DB_VERSION,
    受試者年齡組: $("ageGroupSelect")?.value || "70_79",
    模型規格: $("modelSelect")?.value || "full",
    實時幀率FPS: state.currentFps.toFixed(1),
    丟幀率: $("m_dropRate")?.textContent || "--",
    下肢關鍵點可見度: $("m_visAvg")?.textContent || "--",
    雙膝活動度ROM: $("a_rom")?.textContent || "--",
    不對稱率與軀幹搖擺: $("a_si")?.textContent || "--",
    監測時長秒: state.tugFinalSec,
    數據分析: $("clinicalNormBox")?.innerText || "",
    建議: $("chineseAdviceBox")?.innerText || "",
    已完成輪次摘要: state.completedRounds.map((r) => ({
      roundId: r.roundId,
      evaluatedAt: r.evaluatedAt,
      systemRisk: r.systemJudgment.riskLevel,
      correction: r.correction,
      steadySec: r.telemetry.steadySec
    })),
    合規聲明: "本結果僅為初篩提示，不替代臨床醫生診斷。"
  };

  const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
  downloadBlob(blob, `步態循證評估審計報告_${Date.now()}.json`);
}