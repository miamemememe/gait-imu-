import { $, setText, setHtml } from "./dom.js";
import { state } from "./state.js";
import { THRESHOLDS } from "./config.js";
import { OcclusionAwareAngleFilter } from "./filters.js";
import { calcStdDev, percentile, median } from "./math.js";
import {
  createBoneRatioGuard,
  extractFrameFeatures,
  computeDualTrackSway,
  summarizeGaitWindow
} from "./gaitCore.js";
import { updateCharts } from "./charts.js";
import { recordPoseFrame } from "./recorder.js";
import { logGroupRow } from "./report.js";
import {
  speakGuidance,
  resetLlmPanel,
  evaluateClinicalNorms,
  renderClinicalBaseline,
  triggerLlmGaitAnalysis
} from "./llm.js";

const leftFilter = new OcclusionAwareAngleFilter({
  medianWin: THRESHOLDS.medianWindow,
  minCutoff: THRESHOLDS.filterMinCutoff,
  beta: THRESHOLDS.filterBeta,
  maxDegPerSec: THRESHOLDS.maxKneeDegPerSec,
  maxExtrapSec: THRESHOLDS.maxLegExtrapSec,
  velocityDecay: THRESHOLDS.occlVelocityDecay,
  unfreezeBlendFrames: THRESHOLDS.unfreezeBlendFrames
});

const rightFilter = new OcclusionAwareAngleFilter({
  medianWin: THRESHOLDS.medianWindow,
  minCutoff: THRESHOLDS.filterMinCutoff,
  beta: THRESHOLDS.filterBeta,
  maxDegPerSec: THRESHOLDS.maxKneeDegPerSec,
  maxExtrapSec: THRESHOLDS.maxLegExtrapSec,
  velocityDecay: THRESHOLDS.occlVelocityDecay,
  unfreezeBlendFrames: THRESHOLDS.unfreezeBlendFrames
});

const boneGuard = createBoneRatioGuard();

export function resetPoseFilters() {
  leftFilter.reset();
  rightFilter.reset();
  boneGuard.reset();
}

function clearRollingBuffers() {
  state.leftRomArr = [];
  state.rightRomArr = [];
  state.leftLiftArr = [];
  state.rightLiftArr = [];
  state.leftLiftAngleArr = [];
  state.rightLiftAngleArr = [];
  state.leftAnkYArr = [];
  state.rightAnkYArr = [];
  state.shortTermFrames = [];
  state.liftAngleL = 0;
  state.liftAngleR = 0;
  state.leftStepTimes = [];
  state.rightStepTimes = [];
  state.stepEvents = [];
  state.walkPoseSamples = [];
  state.walkImuSamples = [];
  state.occludedFramesL = 0;
  state.occludedFramesR = 0;
  state.walkTotalFrames = 0;
  state.crouchDetected = false;
  state.crouchDeltaL = 0;
  state.crouchDeltaR = 0;
  state.stanceMinL = 0;
  state.stanceMinR = 0;
}

function resolveTugElapsedSec() {
  if (state.tugFinalSec > 0) return state.tugFinalSec;
  if (state.tugStartMs > 0) return (performance.now() - state.tugStartMs) / 1000;
  return 0;
}

export function updateStepHighlight(stepNo, { doneUpTo = null } = {}) {
  const greenMax = doneUpTo !== null ? doneUpTo : stepNo - 1;
  for (let i = 1; i <= 4; i++) {
    const el = $(`stepCard_${i}`);
    if (!el) continue;
    el.classList.remove("active", "done", "step-active", "step-done");
    if (i <= greenMax) {
      el.classList.add("step-done");
    } else if (i === stepNo) {
      el.classList.add("step-active");
    }
  }
}

function updateElderlyCards({ romL, romR, liftAngleL = 0, liftAngleR = 0, liftSi, si, trunkDeg, cadenceSpm, crouchDetected, crouchDeltaAvg }) {
  const legEl = $("e_legStatus");
  const legSub = $("e_legSub");
  const symEl = $("e_symStatus");
  const balEl = $("e_balStatus");
  const cadEl = $("e_cadStatus");

  if (legEl) {
    if (crouchDetected) {
      legEl.textContent = "對稱微蹲屈膝";
      legEl.className = "metric-val warn-text";
    } else if (Math.abs(romL - romR) > 16 || liftSi > THRESHOLDS.liftSiHighRisk) {
      const weak = romL < romR ? "左腿" : "右腿";
      legEl.textContent = `${weak}活動偏弱`;
      legEl.className = "metric-val fail";
    } else {
      legEl.textContent = "雙腿抬升均衡";
      legEl.className = "metric-val pass";
    }
  }
  if (legSub) {
    const crouchTxt = crouchDetected ? ` · 屈膝基線 +${crouchDeltaAvg.toFixed(0)}°` : "";
    legSub.textContent = `左/右膝 ${romL.toFixed(0)}°/${romR.toFixed(0)}° · 鞋底離地 ${liftAngleL.toFixed(0)}°/${liftAngleR.toFixed(0)}° (差${liftSi.toFixed(0)}%)${crouchTxt}`;
  }
  if (symEl) {
    symEl.textContent = si > THRESHOLDS.siHighRisk ? `左右偏不均 (${si.toFixed(1)}%)` : `步伐對稱 (${si.toFixed(1)}%)`;
    symEl.className = `metric-val ${si > THRESHOLDS.siHighRisk ? "fail" : "pass"}`;
  }
  if (balEl) {
    const swaySafe = THRESHOLDS.swaySafeDeg ?? 9.0;
    balEl.textContent = trunkDeg > swaySafe ? `軀幹搖擺 (${trunkDeg.toFixed(1)}°)` : `中軸平穩 (${trunkDeg.toFixed(1)}°)`;
    balEl.className = `metric-val ${trunkDeg > swaySafe ? "fail" : "pass"}`;
  }
  if (cadEl) {
    cadEl.textContent = `${Math.round(cadenceSpm || 0)} 步/分`;
  }
}

export function processPose(normLm, worldLm, now, opts = {}) {
  const legOccludedL = Boolean(opts.legOccludedL);
  const legOccludedR = Boolean(opts.legOccludedR);
  const viewMode = opts.viewMode || state.viewMode || "OBLIQUE";
  const aspectRatio = opts.aspectRatio || 4 / 3;

  // 統一調用 gaitCore 單幀特徵提取（含腳跟錨定、骨長約束、鞋底觀測、雙軌搖擺）
  const feat = extractFrameFeatures(normLm, worldLm, aspectRatio, viewMode, legOccludedL, legOccludedR, boneGuard);
  const filtL = leftFilter.update(feat.rawL, now, feat.effOcclL);
  const filtR = rightFilter.update(feat.rawR, now, feat.effOcclR);

  state.lastFiltL = filtL;
  state.lastFiltR = filtR;

  collectMae(filtR);
  collectJitter(feat.rawR, filtR);

  // 逐幀短期記憶緩衝（按 3.5 秒時間窗裁剪，跨 iPad / PC 不同幀率一致）
  const memWinMs = (THRESHOLDS.shortTermMemorySec ?? 3.5) * 1000;
  const memMax = THRESHOLDS.shortTermMaxFrames ?? 180;
  const frameSample = {
    tMs: now,
    filtL,
    filtR,
    ankYL: feat.ankYL,
    ankYR: feat.ankYR,
    solePitchL: feat.solePitchL,
    solePitchR: feat.solePitchR,
    soleValidL: feat.soleValidL,
    soleValidR: feat.soleValidR,
    wAnkDiffY: feat.wAnkDiffY,
    refLegLen: feat.refLegLen,
    signedRollDeg: feat.signedRollDeg,
    comSwayDeg: feat.comSwayDeg,
    shTiltDeg: feat.shTiltDeg,
    signedPitchDeg: feat.signedPitchDeg,
    occlL: feat.effOcclL,
    occlR: feat.effOcclR
  };
  state.shortTermFrames.push(frameSample);
  while (state.shortTermFrames.length > memMax || (state.shortTermFrames.length > 1 && now - state.shortTermFrames[0].tMs > memWinMs)) {
    state.shortTermFrames.shift();
  }

  // 即時交替計步顯示
  if (!feat.effOcclL || !feat.effOcclR) {
    const lastEvt = state.stepEvents.at(-1);
    const canStep = !lastEvt || now - lastEvt.tMs > THRESHOLDS.stepMinIntervalMs;
    if (feat.wAnkDiffY > 0.015 && state.prevAnkleDiffY <= 0.015 && canStep) {
      state.leftStepTimes.push(now);
      state.stepEvents.push({ side: "L", tMs: now });
      if (state.leftStepTimes.length > 24) state.leftStepTimes.shift();
      if (state.stepEvents.length > 48) state.stepEvents.shift();
    } else if (feat.wAnkDiffY < -0.015 && state.prevAnkleDiffY >= -0.015 && canStep) {
      state.rightStepTimes.push(now);
      state.stepEvents.push({ side: "R", tMs: now });
      if (state.rightStepTimes.length > 24) state.rightStepTimes.shift();
      if (state.stepEvents.length > 48) state.stepEvents.shift();
    }
    state.prevAnkleDiffY = feat.wAnkDiffY;
  }

  const imuFresh = now - (state.latestImu?.updatedAtMs || 0) < 3500;
  const phoneImuSi = imuFresh ? state.latestImu?.imuSiPct || 0 : 0;
  const wearPos = state.latestImu?.wearPos || "waist_center";

  // 實時短期記憶窗口匯總
  const live = summarizeGaitWindow(state.shortTermFrames, {
    viewMode,
    hasCalib: state.calibKneeLArr.length >= 10 || state.tugState === "WALKING" || state.tugState === "COMPLETED",
    kneeBaseL: state.kneeBaseL,
    kneeBaseR: state.kneeBaseR,
    imuSiPct: phoneImuSi,
    wearPos,
    imuFresh
  });

  const imuCadence = imuFresh ? state.latestImu?.cadenceSpm || 0 : 0;
  const fusedCadence = imuCadence > 30 && live.cadenceSpm > 30
    ? Math.round(imuCadence * 0.65 + live.cadenceSpm * 0.35)
    : (imuCadence || live.cadenceSpm || 0);
  state.fusedCadenceSpm = fusedCadence;
  state.liftAngleL = live.liftAngleL;
  state.liftAngleR = live.liftAngleR;
  state.crouchDetected = live.crouchDetected;
  state.lastMetrics = { ...live, cadenceSpm: fusedCadence, avgVis: state.avgVis };

  if (state.totalFrames % 3 === 0) {
    setText("a_kneeAngle", `${feat.rawR.toFixed(1)}° / ${filtR.toFixed(1)}°`);
    setText("a_rom", `${live.romL.toFixed(1)}° / ${live.romR.toFixed(1)}°`);
    setText("a_si", `${live.si.toFixed(1)}% / ${live.trunkDeg.toFixed(1)}°`);
    updateElderlyCards({
      ...live,
      cadenceSpm: fusedCadence,
      crouchDeltaAvg: (live.crouchDeltaL + live.crouchDeltaR) / 2
    });
  }

  if (state.totalFrames % 10 === 0 && Math.max(live.romL, live.romR) > 8) {
    const cb = evaluateClinicalNorms({
      ageGroup: $("ageGroupSelect")?.value || "70_79",
      ...state.lastMetrics
    });
    renderClinicalBaseline(cb);
  }

  runStandingGaitMachine(frameSample, now);
  updateCharts(filtL, filtR, live.romL, live.romR, live.si, live.trunkDeg, state.tugFinalSec);
  recordPoseFrame({ now, rawL: feat.rawL, rawR: feat.rawR, filtL, filtR, romL: live.romL, romR: live.romR, si: live.si, trunkDeg: live.trunkDeg, worldLm });
}

function summarizeSteadyWindow() {
  const samples = state.walkPoseSamples;
  const totalSec = state.tugFinalSec || THRESHOLDS.walkSec;
  const startCut = totalSec > 9 ? THRESHOLDS.steadyTrimStartSec : (totalSec > 4 ? 0.3 : 0);
  const endCut = totalSec > 9 ? Math.max(startCut + 2.0, totalSec - THRESHOLDS.steadyTrimEndSec) : (totalSec > 4 ? totalSec - 0.3 : totalSec);

  let steady = samples.filter((s) => s.relSec >= startCut && s.relSec <= endCut);
  if (steady.length < 20) steady = samples;

  const steadyImu = state.walkImuSamples.filter((s) => s.relMs >= startCut * 1000 && s.relMs <= endCut * 1000);
  const steadyImuCadence = steadyImu.length ? Math.round(median(steadyImu.map((s) => s.cadenceSpm).filter((v) => v > 0))) : 0;
  const steadyImuSi = steadyImu.length ? Number(median(steadyImu.map((s) => s.imuSiPct)).toFixed(1)) : 0;
  const steadyImuR1R2 = steadyImu.length ? Number(median(steadyImu.map((s) => s.r1r2Ratio ?? 1)).toFixed(2)) : 1.0;
  const steadyImuTwist = steadyImu.length ? Number(median(steadyImu.map((s) => s.twistAsymPct || 0)).toFixed(1)) : 0;

  const core = summarizeGaitWindow(steady, {
    viewMode: state.viewMode || "OBLIQUE",
    hasCalib: state.calibKneeLArr.length >= 10,
    kneeBaseL: state.kneeBaseL,
    kneeBaseR: state.kneeBaseR,
    imuSiPct: steadyImuSi,
    wearPos: state.latestImu?.wearPos || "waist_center",
    imuFresh: steadyImu.length > 0
  });

  state.steadyDurSec = steady.length >= 2 ? steady.at(-1).relSec - steady[0].relSec : totalSec;

  return {
    ...core,
    elapsedSec: totalSec,
    steadyDurSec: state.steadyDurSec,
    avgVis: Number((state.avgVis || 0).toFixed(2)),
    steadyImuCadence: steadyImuCadence || core.cadenceSpm || state.fusedCadenceSpm,
    steadyImuSi,
    steadyImuR1R2,
    steadyImuTwist
  };
}

function runStandingGaitMachine(sample, now) {
  if (state.tugState === "WAIT_OK") {
    updateStepHighlight(2);
    setText("a_tugState", "全身已就位，請比 OK 或點「立即開始校準」");
    return;
  }

  if (state.tugState === "CALIBRATING") {
    updateStepHighlight(3);
    if (!state.calibStartMs) state.calibStartMs = now;
    const elapsed = (now - state.calibStartMs) / 1000;
    if (!sample.occlL) state.calibKneeLArr.push(sample.filtL);
    if (!sample.occlR) state.calibKneeRArr.push(sample.filtR);

    setText("a_tugState", `站立校準中 · ${elapsed.toFixed(1)} / ${THRESHOLDS.calibSec.toFixed(0)} 秒`);

    if (elapsed >= THRESHOLDS.calibSec) {
      state.kneeBaseL = state.calibKneeLArr.length ? median(state.calibKneeLArr) : 2.0;
      state.kneeBaseR = state.calibKneeRArr.length ? median(state.calibKneeRArr) : 2.0;
      clearRollingBuffers();
      state.tugState = "READY_TO_WALK";
      speakGuidance("校準完成，請自然走動十二秒", true);
    }
    return;
  }

  if (state.tugState === "READY_TO_WALK") {
    updateStepHighlight(3);
    setText("a_tugState", "請開始自然走動或原地踏步…");
    const moved = Math.abs(sample.filtL - state.kneeBaseL) > 10 || Math.abs(sample.filtR - state.kneeBaseR) > 10;
    if (moved) {
      state.tugState = "WALKING";
      state.tugStartMs = now;
      state.tugFinalSec = 0;
    }
    return;
  }

  if (state.tugState === "WALKING") {
    if (!$("stepCard_3")?.classList.contains("step-done")) {
      updateStepHighlight(3);
    }
    const elapsedSec = (now - state.tugStartMs) / 1000;
    state.tugFinalSec = elapsedSec;
    state.walkTotalFrames++;
    if (sample.occlL) state.occludedFramesL++;
    if (sample.occlR) state.occludedFramesR++;

    state.walkPoseSamples.push({ ...sample, relSec: elapsedSec });

    setText(
      "a_tugState",
      `採集中 · ${elapsedSec.toFixed(1)} / ${THRESHOLDS.walkSec.toFixed(0)} 秒 (${state.stepEvents.length}步)`
    );

    if (elapsedSec >= THRESHOLDS.walkSec) {
      state.tugState = "COMPLETED";
      updateStepHighlight(4, { doneUpTo: 3 });
      const summary = summarizeSteadyWindow();
      state.lastMetrics = summary;
      setHtml("a_tugState", `<span class="pass">評估完畢 · 穩態 ${summary.steadyDurSec.toFixed(2)}秒</span>`);
      setText("a_rom", `${summary.romL.toFixed(1)}° / ${summary.romR.toFixed(1)}°`);
      setText("a_si", `${summary.si.toFixed(1)}% / ${summary.trunkDeg.toFixed(1)}°`);
      updateElderlyCards({
        ...summary,
        cadenceSpm: summary.steadyImuCadence,
        crouchDeltaAvg: (summary.crouchDeltaL + summary.crouchDeltaR) / 2
      });
      try {
        logGroupRow(summary.crouchDetected ? "自動計入（對稱微蹲）" : "自動計入（穩態評估）");
      } catch (e) {
        console.warn("[metrics] logGroupRow 略過:", e?.message || e);
      }
      triggerLlmGaitAnalysis(summary);
    }
  }
}

export function skipOkAndCalibrate() {
  state.tugState = "CALIBRATING";
  state.calibStartMs = performance.now();
  state.calibKneeLArr = [];
  state.calibKneeRArr = [];
  state.trunkBaselineDeg = null;
  clearRollingBuffers();
  resetLlmPanel("新一輪校準已開始，請站穩 4 秒後自然走動 12 秒…");
  speakGuidance("開始校準，請保持自然站立四秒鐘", true);
}

export function resetTug() {
  state.tugState = "WAIT_OK";
  state.calibStartMs = 0;
  state.calibFrames = 0;
  state.tugStartMs = 0;
  state.tugFinalSec = 0;
  state.trunkBaselineDeg = null;
  state.calibKneeLArr = [];
  state.calibKneeRArr = [];
  clearRollingBuffers();
  resetPoseFilters();
  updateStepHighlight(2);
  resetLlmPanel("已重置，等待比 OK 手勢或點擊「立即開始校準」…");
  setText("a_tugState", "已重置 · 請比 OK 或點擊開始校準");
}

function collectMae(filtR) {
  if (!state.maeCollecting) return;
  const input = $("trueAngleInput");
  const trueAngle = parseFloat(input?.value) || 0;
  state.maeSamples.push(Math.abs(filtR - trueAngle));
  setText("m_mae", `採集中 ${state.maeSamples.length}/100…`);
  if (state.maeSamples.length >= 100) {
    state.maeCollecting = false;
    const mae = state.maeSamples.reduce((a, b) => a + b, 0) / state.maeSamples.length;
    const ok = mae <= THRESHOLDS.maeMax;
    setHtml("m_mae", `<span class="${ok ? "pass" : "fail"}">${mae.toFixed(2)}° · ${ok ? "達標" : "偏高"}</span>`);
  }
}

function collectJitter(rawR, filtR) {
  if (!state.jitterCollecting) return;
  state.jitterRawSamples.push(rawR);
  state.jitterFilteredSamples.push(filtR);
}

export function startMaeCollection() {
  state.maeSamples = [];
  state.maeCollecting = true;
  setText("m_mae", "採集中 0/100…");
}

export function resetDropStats() {
  state.totalFrames = 0;
  state.droppedFrames = 0;
  setText("m_dropRate", "0.0% (0/0)");
}

export function startJitterTest() {
  state.jitterRawSamples = [];
  state.jitterFilteredSamples = [];
  state.jitterCollecting = true;
  setText("a_jitter", "採集中 · 請保持站立靜止 5 秒…");
  const btn = $("btnJitter");
  if (btn) btn.disabled = true;

  setTimeout(() => {
    state.jitterCollecting = false;
    if (btn) btn.disabled = false;
    if (state.jitterFilteredSamples.length < 10) {
      setHtml("a_jitter", '<span class="warn-text">有效樣本不足（請確保全身入畫）</span>');
      return;
    }
    const rawSd = calcStdDev(state.jitterRawSamples);
    const filtSd = calcStdDev(state.jitterFilteredSamples);
    const ok = filtSd < THRESHOLDS.jitterSdMax;
    setHtml("a_jitter", `<span class="${ok ? "pass" : "fail"}">${filtSd.toFixed(2)}°</span> · 原始 ${rawSd.toFixed(2)}°`);
  }, 5000);
}

export function calcTugError() {
  const effectiveSec = resolveTugElapsedSec();
  const input = $("manualTugInput");
  const manual = parseFloat(input?.value) || 0;
  const err = Math.abs(effectiveSec - manual);
  const ok = err <= THRESHOLDS.tugErrMax;
  setHtml("a_tugErr", `<span class="${ok ? "pass" : "fail"}">${err.toFixed(2)} 秒 · ${ok ? "達標" : "超差"}</span>`);
}


/** 導入視頻直走模式：跳過站立校準，直接進入 WALKING 採集 */
export function startDirectVideoWalk(videoName = "") {
  state.tugState = "WALKING";
  state.calibStartMs = 0;
  state.calibKneeLArr = [];
  state.calibKneeRArr = [];
  state.kneeBaseL = 18.0;
  state.kneeBaseR = 18.0;
  state.trunkBaselineDeg = null;
  clearRollingBuffers();
  resetPoseFilters();
  state.tugStartMs = performance.now();
  state.tugFinalSec = 0;
  updateStepHighlight(4, { doneUpTo: 3 });
  resetLlmPanel(`正在分析導入視頻「${videoName}」…`);
  setText("a_tugState", `視頻分析中 · ${videoName}`);
}

/** 導入視頻播畢結算：即使視頻不足 12 秒也立即匯總並觸發 AI 審校報告 */
export function finalizeImportedVideoWalk() {
  if (state.tugState === "COMPLETED") return;
  if (state.tugState !== "WALKING") {
    state.tugState = "COMPLETED";
    resetLlmPanel("視頻播畢但未進入步行採集（若視頻開頭無 4 秒站立，請取消勾選「開頭含 4 秒站立校準」）");
    setText("a_tugState", "視頻播畢 · 未進入步行採集");
    return;
  }
  if (state.walkPoseSamples.length < 3) {
    state.tugState = "COMPLETED";
    resetLlmPanel(`視頻播畢但有效全身幀不足（僅 ${state.walkPoseSamples.length} 幀），請確認雙腳入畫後重試`);
    setHtml("a_tugState", `<span class="warn-text">有效幀不足 (${state.walkPoseSamples.length}幀)</span>`);
    return;
  }
  state.tugState = "COMPLETED";
  updateStepHighlight(4, { doneUpTo: 3 });
  try {
    const summary = summarizeSteadyWindow();
    state.lastMetrics = summary;
    setHtml("a_tugState", `<span class="pass">視頻評估完畢 · 穩態 ${summary.steadyDurSec.toFixed(2)}秒</span>`);
    setText("a_rom", `${summary.romL.toFixed(1)}° / ${summary.romR.toFixed(1)}°`);
    setText("a_si", `${summary.si.toFixed(1)}% / ${summary.trunkDeg.toFixed(1)}°`);
    updateElderlyCards({
      ...summary,
      cadenceSpm: summary.steadyImuCadence,
      crouchDeltaAvg: (summary.crouchDeltaL + summary.crouchDeltaR) / 2
    });
    try {
      logGroupRow("導入視頻自動計入");
    } catch (e) {
      console.warn("[metrics] logGroupRow 略過:", e?.message || e);
    }
    triggerLlmGaitAnalysis(summary);
  } catch (err) {
    console.error("[metrics] finalizeImportedVideoWalk 異常:", err);
    resetLlmPanel(`結算異常：${err?.message || err}（請點「重新生成報告」）`);
  }
}