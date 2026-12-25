import {
  FilesetResolver,
  PoseLandmarker,
  DrawingUtils
} from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";

import { state } from "./state.js";
import { THRESHOLDS, MODEL_URL, WASM_URL } from "./config.js";
import { setText, setHtml, $ } from "./dom.js";
import { LandmarkSmoother } from "./filters.js";
import { processPose, resetPoseFilters, skipOkAndCalibrate, startDirectVideoWalk, finalizeImportedVideoWalk } from "./metrics.js";

let video = null;
let canvas = null;
let ctx = null;
let drawingUtils = null;
let rafId = null;
let importedVideoUrl = null;
let isVideoFileMode = false;
let lastDetectTs = 0;
let lastVideoProgressMs = 0;

const avatarSmoother = new LandmarkSmoother(33, THRESHOLDS.avatarMinCutoff, THRESHOLDS.avatarBeta);
let prevLowerNorm = null; // 用於防左右腿互換校驗

const CANVAS = {
  bg: "#F0F7FE",
  grid: "#E4EEF9",
  skeleton: "#0C4A6E",
  limbLeft: "#0284C7",
  limbRight: "#F97316"
};

export async function loadPoseModel(variant = "full") {
  setText("m_load", `正在加載 ${variant.toUpperCase()}…`);
  const t0 = performance.now();

  try {
    if (!state.visionResolver) {
      state.visionResolver = await FilesetResolver.forVisionTasks(WASM_URL);
    }
    if (state.poseLandmarker) {
      state.poseLandmarker.close();
      state.poseLandmarker = null;
    }

    let modelAssetPath = MODEL_URL(variant);
    if (!location.hostname.endsWith("github.io") && location.protocol !== "file:") {
      try {
        const localUrl = `/pose_landmarker_${variant}.task`;
        const r = await fetch(localUrl, { method: "HEAD" });
        if (r.ok) modelAssetPath = localUrl;
      } catch {}
    }

    try {
      state.poseLandmarker = await PoseLandmarker.createFromOptions(state.visionResolver, {
        baseOptions: { modelAssetPath, delegate: "GPU" },
        runningMode: "VIDEO",
        numPoses: 1
      });
    } catch (gpuErr) {
      console.warn("[pose] GPU delegate 不可用，自動降級 CPU:", gpuErr.message);
      state.poseLandmarker = await PoseLandmarker.createFromOptions(state.visionResolver, {
        baseOptions: { modelAssetPath, delegate: "CPU" },
        runningMode: "VIDEO",
        numPoses: 1
      });
    }

    state.firstFrameRecorded = false;
    avatarSmoother.reset();
    prevLowerNorm = null;
    const ms = (performance.now() - t0).toFixed(0);
    setHtml("m_load", `<span class="pass">${variant.toUpperCase()} 就緒 · ${ms} ms</span>`);
  } catch (err) {
    setHtml("m_load", `<span class="fail">加載失敗: ${err.message}</span>`);
  }
}

export async function switchCameraStream(facingMode = "user") {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error("請使用 HTTPS（帶受信憑證）或 localhost 訪問以啟用攝像頭");
  }
  if (importedVideoUrl) {
    URL.revokeObjectURL(importedVideoUrl);
    importedVideoUrl = null;
  }
  isVideoFileMode = false;
  if (video) {
    video.onended = null;
    video.removeAttribute("src");
  }
  if (video && video.srcObject) {
    video.srcObject.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
  }
  const backBtn = $("btnBackToCam");
  if (backBtn) backBtn.disabled = true;
  setText("s_importVideoStatus", "當前模式：實時攝像頭");

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: { ideal: facingMode } },
      audio: false
    });
  } catch {
    stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
  }

  video.srcObject = stream;
  video.setAttribute("playsinline", "true");
  video.setAttribute("webkit-playsinline", "true");
  video.muted = true;
  await video.play();

  // iPad 豎屏/橫屏自適應同步 canvas 比例，防止人物拉伸或切腳
  if (video.videoWidth && video.videoHeight && canvas) {
    const isPortrait = video.videoHeight > video.videoWidth;
    canvas.width = isPortrait ? 480 : 640;
    canvas.height = isPortrait ? 640 : 480;
  }

  if (rafId === null) predictLoop();
}


/** 精細調控版：導入本地視頻文件，直接復用主系統全鏈路（骨架/圖表/卡片/AI審校） */
export async function loadVideoFileSource(file, { hasCalib = false } = {}) {
  if (!file) return;
  if (!video) video = $("webcam");
  if (!canvas) {
    canvas = $("canvas");
    ctx = canvas.getContext("2d");
    drawingUtils = new DrawingUtils(ctx);
  }
  if (!state.poseLandmarker) {
    await loadPoseModel($("modelSelect")?.value || "full");
  }

  // 先暫停舊循環，避免切換視頻瞬間在 videoWidth=0 時呼叫 detectForVideo 導致循環崩潰
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }

  // 停止攝像頭流，切換至本地視頻
  if (video.srcObject) {
    video.srcObject.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
  }
  if (importedVideoUrl) {
    URL.revokeObjectURL(importedVideoUrl);
  }

  isVideoFileMode = true;
  importedVideoUrl = URL.createObjectURL(file);
  video.pause();
  video.src = importedVideoUrl;
  video.loop = false;
  video.muted = true;
  video.setAttribute("playsinline", "true");
  video.setAttribute("webkit-playsinline", "true");
  video.load();
  state.lastVideoTime = -1;
  lastVideoProgressMs = performance.now();
  avatarSmoother.reset();
  prevLowerNorm = null;

  await new Promise((resolve, reject) => {
    const onReady = () => {
      video.removeEventListener("loadeddata", onReady);
      video.removeEventListener("error", onErr);
      resolve();
    };
    const onErr = () => {
      video.removeEventListener("loadeddata", onReady);
      video.removeEventListener("error", onErr);
      reject(new Error("無法解碼該視頻文件（請確認為 MP4/H.264 或 WebM）"));
    };
    video.addEventListener("loadeddata", onReady);
    video.addEventListener("error", onErr);
  });

  if (video.videoWidth && video.videoHeight && canvas) {
    const isPortrait = video.videoHeight > video.videoWidth;
    canvas.width = isPortrait ? 480 : 640;
    canvas.height = isPortrait ? 640 : 480;
  }

  const backBtn = $("btnBackToCam");
  if (backBtn) backBtn.disabled = false;
  setText("s_importVideoStatus", `正在回放：${file.name} (${(video.duration || 0).toFixed(1)}s)`);

  video.onended = () => {
    setText("s_importVideoStatus", `回放完成：${file.name}（可重選視頻或切回攝像頭）`);
    finalizeImportedVideoWalk();
  };

  if (hasCalib) {
    skipOkAndCalibrate();
  } else {
    startDirectVideoWalk(file.name);
  }

  await video.play();
  predictLoop();
}

export async function returnToLiveCamera() {
  await switchCameraStream($("cameraFacingSelect")?.value || "user");
}

export async function initCamera() {
  video = $("webcam");
  canvas = $("canvas");
  ctx = canvas.getContext("2d");
  drawingUtils = new DrawingUtils(ctx);

  const initialVariant = $("modelSelect")?.value || "full";
  await loadPoseModel(initialVariant);
  await switchCameraStream($("cameraFacingSelect")?.value || "user");

  video.addEventListener("loadeddata", () => {
    if (rafId === null) predictLoop();
  });
}

function predictLoop() {
  rafId = requestAnimationFrame(predictLoop);
  const now = performance.now();

  if (
    !state.poseLandmarker ||
    !video ||
    video.readyState < 2 ||
    video.videoWidth === 0 ||
    video.videoHeight === 0
  ) {
    return;
  }

  if (isVideoFileMode) {
    const dur = Number(video.duration || 0);
    const nearEnd = dur > 0.5 && video.currentTime >= dur - 0.12;
    const stalledAtEnd = nearEnd && (video.paused || (lastVideoProgressMs > 0 && now - lastVideoProgressMs > 500));
    if (video.ended || stalledAtEnd) {
      finalizeImportedVideoWalk();
      return;
    }
  }

  if (video.currentTime !== state.lastVideoTime) {
    state.lastVideoTime = video.currentTime;
    lastVideoProgressMs = now;

    try {
      const t0 = performance.now();
      const ts = Math.max(Math.round(t0), lastDetectTs + 1);
      lastDetectTs = ts;
      const result = state.poseLandmarker.detectForVideo(video, ts);
      const inferCost = performance.now() - t0;

      if (!state.firstFrameRecorded) {
        state.firstFrameRecorded = true;
        setText("m_firstFrame", `${inferCost.toFixed(1)} ms`);
      }

      state.fpsFrameCount++;
      if (now - state.lastFpsTime >= 1000) {
        state.currentFps = (state.fpsFrameCount * 1000) / (now - state.lastFpsTime);
        const fpsHtml =
          state.currentFps < 8.0
            ? `<span class="warn-text">${state.currentFps.toFixed(1)} FPS (偏低·已由IMU補償)</span>`
            : `${state.currentFps.toFixed(1)} FPS · ${inferCost.toFixed(1)} ms`;
        setHtml("m_fps", fpsHtml);
        state.fpsFrameCount = 0;
        state.lastFpsTime = now;
      }

      renderStage(result, now);
    } catch (err) {
      console.warn("[pose] 單幀推理異常（已跳過該幀）:", err?.message || err);
    }
  }
}

/**
 * 基於雙髖像素寬 / 軀幹像素高 精準判定正面 / 斜側 / 正側視角
 */
function classifyViewMode(normLm) {
  const hipW = Math.abs(normLm[23].x - normLm[24].x);
  const shW = Math.abs(normLm[11].x - normLm[12].x);
  const midShY = (normLm[11].y + normLm[12].y) / 2;
  const midHipY = (normLm[23].y + normLm[24].y) / 2;
  const torsoH = Math.max(0.08, Math.abs(midHipY - midShY));

  const ratio = (hipW * 0.65 + shW * 0.35) / torsoH;
  state.hipTorsoRatio = 0.8 * state.hipTorsoRatio + 0.2 * ratio;

  if (state.hipTorsoRatio >= THRESHOLDS.frontHipRatioMin) return "FRONT";
  if (state.hipTorsoRatio <= THRESHOLDS.sideHipRatioMax) return "SIDE";
  return "OBLIQUE";
}

/**
 * 防左右腿瞬間互換校驗（側身交叉步最常見的 2D 誤檢）
 * 若左右膝/踝同時大幅跳變，且互換後與上一幀位移顯著更小，則回正左右索引
 */
function guardLeftRightSwap(normLm, worldLm) {
  const cur = {
    lk: normLm[25], rk: normLm[26],
    la: normLm[27], ra: normLm[28]
  };
  if (!prevLowerNorm) {
    prevLowerNorm = {
      lk: { x: cur.lk.x, y: cur.lk.y },
      rk: { x: cur.rk.x, y: cur.rk.y },
      la: { x: cur.la.x, y: cur.la.y },
      ra: { x: cur.ra.x, y: cur.ra.y }
    };
    return { normLm, worldLm, swapped: false };
  }

  const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const directCost =
    d(cur.lk, prevLowerNorm.lk) + d(cur.rk, prevLowerNorm.rk) +
    d(cur.la, prevLowerNorm.la) + d(cur.ra, prevLowerNorm.ra);
  const swapCost =
    d(cur.lk, prevLowerNorm.rk) + d(cur.rk, prevLowerNorm.lk) +
    d(cur.la, prevLowerNorm.ra) + d(cur.ra, prevLowerNorm.la);

  let outNorm = normLm;
  let outWorld = worldLm;
  let swapped = false;

  // 僅當存在明顯大幅跳動（directCost > 0.14）且互換代價明顯更小時才觸發攔截
  if (directCost > 0.14 && swapCost < directCost * THRESHOLDS.swapGuardMargin) {
    outNorm = normLm.slice();
    outWorld = worldLm.slice();
    for (const [lIdx, rIdx] of [[25, 26], [27, 28], [29, 30], [31, 32]]) {
      [outNorm[lIdx], outNorm[rIdx]] = [outNorm[rIdx], outNorm[lIdx]];
      [outWorld[lIdx], outWorld[rIdx]] = [outWorld[rIdx], outWorld[lIdx]];
    }
    swapped = true;
  }

  prevLowerNorm = {
    lk: { x: outNorm[25].x, y: outNorm[25].y },
    rk: { x: outNorm[26].x, y: outNorm[26].y },
    la: { x: outNorm[27].x, y: outNorm[27].y },
    ra: { x: outNorm[28].x, y: outNorm[28].y }
  };
  return { normLm: outNorm, worldLm: outWorld, swapped };
}

/**
 * 簡易舉手比 OK / 揮手啟動檢測（手腕高於肩部且穩定 12 幀）
 */
function checkHandRaiseStart(normLm) {
  if (!state.okGestureEnabled || state.tugState !== "WAIT_OK") return;
  const lRaised = (normLm[15].visibility ?? 0) > 0.6 && normLm[15].y < normLm[11].y - 0.04;
  const rRaised = (normLm[16].visibility ?? 0) > 0.6 && normLm[16].y < normLm[12].y - 0.04;
  if (lRaised || rRaised) {
    state.okHoldFrames = (state.okHoldFrames || 0) + 1;
    if (state.okHoldFrames >= 12) {
      state.okHoldFrames = 0;
      skipOkAndCalibrate();
    }
  } else {
    state.okHoldFrames = Math.max(0, (state.okHoldFrames || 0) - 1);
  }
}

function renderStage(result, now) {
  const showRaw = $("showRawVideo")?.checked;
  const w = canvas.width;
  const h = canvas.height;

  if (showRaw) {
    ctx.drawImage(video, 0, 0, w, h);
  } else {
    ctx.fillStyle = CANVAS.bg;
    ctx.fillRect(0, 0, w, h);
    drawPrivacyGrid(ctx, w, h);
  }

  if (!result.landmarks.length || !result.worldLandmarks.length) {
    prevLowerNorm = null;
    drawStatusBanner(ctx, w, "未檢測到真人全身（已過濾背景雜物），請站立於鏡頭前 1.8~2.5 米", "#64748B");
    return;
  }

  const guarded = guardLeftRightSwap(result.landmarks[0], result.worldLandmarks[0]);
  const normLm = guarded.normLm;
  const worldLm = guarded.worldLm;

  const lowerIds = [23, 24, 25, 26, 27, 28];
  const lowerInBounds = lowerIds.every(
    (i) => normLm[i].x >= -0.02 && normLm[i].x <= 1.02 && normLm[i].y >= 0.0 && normLm[i].y <= 1.04
  );
  const visOf = (i) => Math.min(normLm[i].visibility ?? 0, worldLm[i].visibility ?? 0);
  const visList = lowerIds.map(visOf);
  const minVis = Math.min(...visList);
  const avgVis = visList.reduce((a, b) => a + b, 0) / visList.length;

  // 單腿獨立可見度與遠側遮擋判定
  const viewMode = classifyViewMode(normLm);
  state.viewMode = viewMode;

  // 正側面（SIDE）遠側髖幾乎全程被軀幹遮擋，改為只驗膝+踝且放寬至 sideLegVisMin，避免 93% 誤丟棄
  const isSide = viewMode === "SIDE";
  const leftVis = isSide
    ? Math.min(visOf(25), visOf(27))
    : Math.min(visOf(23), visOf(25), visOf(27));
  const rightVis = isSide
    ? Math.min(visOf(26), visOf(28))
    : Math.min(visOf(24), visOf(26), visOf(28));
  const visThresh = isSide ? (THRESHOLDS.sideLegVisMin ?? 0.30) : THRESHOLDS.legVisMin;

  const knee2dDist = Math.hypot(normLm[25].x - normLm[26].x, normLm[25].y - normLm[26].y);
  const overlapNear = viewMode !== "FRONT" && knee2dDist < (isSide ? 0.022 : 0.032);
  const leftFarther = (worldLm[25].z ?? 0) > (worldLm[26].z ?? 0) + 0.04;
  const rightFarther = (worldLm[26].z ?? 0) > (worldLm[25].z ?? 0) + 0.04;

  const legOccludedL = leftVis < visThresh || (overlapNear && leftFarther && leftVis < (isSide ? 0.45 : 0.72));
  const legOccludedR = rightVis < visThresh || (overlapNear && rightFarther && rightVis < (isSide ? 0.45 : 0.72));
  state.legOccludedL = legOccludedL;
  state.legOccludedR = legOccludedR;
  state.avgVis = avgVis;
  state.minVis = minVis;

  setText("m_visAvg", `均值 ${avgVis.toFixed(2)} · 左 ${leftVis.toFixed(2)} / 右 ${rightVis.toFixed(2)}`);

  // 使用座標平滑器渲染火柴人，消除畫面跳動
  const smoothNormLm = avatarSmoother.smooth(normLm, now);
  const avatarMode = $("avatarModeSelect")?.value || "stickman";
  drawAvatarByMode(ctx, drawingUtils, smoothNormLm, w, h, avatarMode, legOccludedL, legOccludedR);

  state.totalFrames++;
  const aspectRatio = video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 4 / 3;

  // 只有當雙腿同時低可見度或超出邊界時，才觸發全局遮擋計數
  const bothLost = !lowerInBounds || (avgVis < THRESHOLDS.visMin && legOccludedL && legOccludedR);

  if (bothLost) {
    state.occlusionStreak++;
    if (state.occlusionStreak <= THRESHOLDS.maxOcclusionFrames && state.lastGoodPose) {
      processPose(state.lastGoodPose.normLm, state.lastGoodPose.worldLm, now, {
        aspectRatio,
        viewMode,
        legOccludedL: true,
        legOccludedR: true,
        minVis
      });
    } else {
      state.droppedFrames++;
      resetPoseFilters();
      avatarSmoother.reset();
      prevLowerNorm = null;
      setText("a_kneeAngle", "等待雙腿入畫");
      setText("a_tugState", "請退後：需全身及雙腳入畫");
      drawStatusBanner(ctx, w, "⚠ 雙腳超出畫面或遮擋過久，請退後讓全身入畫", "#EA580C");
    }
  } else {
    state.occlusionStreak = 0;
    state.lastGoodPose = { normLm, worldLm };
    checkHandRaiseStart(normLm);

    processPose(normLm, worldLm, now, {
      aspectRatio,
      viewMode,
      legOccludedL,
      legOccludedR,
      minVis
    });

    const viewLabel =
      viewMode === "FRONT" ? "正面模式" : viewMode === "OBLIQUE" ? "斜側最佳視角" : "正側模式(建議轉至45°斜側)";
    const lTag = legOccludedL ? "左膝(藍): 遮擋平滑中" : `左膝(藍): ${(state.lastFiltL || 0).toFixed(0)}°`;
    const rTag = legOccludedR ? "右膝(橙): 遮擋平滑中" : `右膝(橙): ${(state.lastFiltR || 0).toFixed(0)}°`;

    if (state.tugState === "WAIT_OK") {
      drawStatusBanner(ctx, w, `👌 全身已就位（${viewLabel}）！請舉手比 OK 或點下方「立即開始校準」`, "#0284C7");
    } else {
      drawStatusBanner(
        ctx,
        w,
        `✔ ${viewLabel} | ${lTag} · ${rTag}${guarded.swapped ? " · 已攔截換腿" : ""}`,
        viewMode === "SIDE" ? "#D97706" : "#0284C7"
      );
    }
  }

  const pct = state.totalFrames ? (state.droppedFrames / state.totalFrames) * 100 : 0;
  state.dropRatePct = pct;
  setText("m_dropRate", `${pct.toFixed(1)}% (${state.droppedFrames}/${state.totalFrames})`);
}

function drawAvatarByMode(context, dUtils, lm, w, h, mode, occlL, occlR) {
  if (mode === "raw") {
    dUtils.drawConnectors(lm, PoseLandmarker.POSE_CONNECTIONS, { color: CANVAS.skeleton, lineWidth: 2.5 });
    dUtils.drawLandmarks(lm, { radius: 3.5, color: CANVAS.limbLeft, fillColor: "#FFFFFF" });
    return;
  }

  const pt = (idx) => ({ x: lm[idx].x * w, y: lm[idx].y * h, v: lm[idx].visibility ?? 0 });
  const mid = (p1, p2) => ({ x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 });

  const nose = pt(0);
  const lSh = pt(11), rSh = pt(12);
  const lEl = pt(13), rEl = pt(14);
  const lWr = pt(15), rWr = pt(16);
  const lHip = pt(23), rHip = pt(24);
  const lKn = pt(25), rKn = pt(26);
  const lAnk = pt(27), rAnk = pt(28);
  const lToe = pt(31), rToe = pt(32);

  const neck = mid(lSh, rSh);
  const pelvis = mid(lHip, rHip);
  const shWidth = Math.hypot(lSh.x - rSh.x, lSh.y - rSh.y);
  const headRadius = Math.max(18, Math.min(42, shWidth * 0.38 || 26));

  context.save();
  context.lineCap = "round";
  context.lineJoin = "round";

  if (mode === "capsule") {
    context.fillStyle = "rgba(2, 132, 199, 0.15)";
    context.strokeStyle = CANVAS.skeleton;
    context.lineWidth = 3;
    context.beginPath();
    context.moveTo(lSh.x, lSh.y);
    context.lineTo(rSh.x, rSh.y);
    context.lineTo(rHip.x, rHip.y);
    context.lineTo(lHip.x, lHip.y);
    context.closePath();
    context.fill();
    context.stroke();
  }

  drawLimb(context, neck, pelvis, CANVAS.skeleton, mode === "capsule" ? 10 : 6, false);
  drawLimb(context, lSh, rSh, CANVAS.skeleton, 5, false);
  drawLimb(context, lHip, rHip, CANVAS.skeleton, 5, false);

  const limbW = mode === "capsule" ? 11 : 6;
  drawLimb(context, lSh, lEl, CANVAS.limbLeft, limbW - 1, false);
  drawLimb(context, lEl, lWr, CANVAS.limbLeft, limbW - 2, false);
  drawLimb(context, lHip, lKn, CANVAS.limbLeft, limbW + 1, occlL);
  drawLimb(context, lKn, lAnk, CANVAS.limbLeft, limbW, occlL);
  drawLimb(context, lAnk, lToe, CANVAS.limbLeft, limbW - 1, occlL);

  drawLimb(context, rSh, rEl, CANVAS.limbRight, limbW - 1, false);
  drawLimb(context, rEl, rWr, CANVAS.limbRight, limbW - 2, false);
  drawLimb(context, rHip, rKn, CANVAS.limbRight, limbW + 1, occlR);
  drawLimb(context, rKn, rAnk, CANVAS.limbRight, limbW, occlR);
  drawLimb(context, rAnk, rToe, CANVAS.limbRight, limbW - 1, occlR);

  const headCenter = { x: nose.x, y: Math.min(nose.y, neck.y - headRadius * 0.9) };
  drawLimb(context, neck, headCenter, CANVAS.skeleton, 5, false);
  context.fillStyle = "#FFFFFF";
  context.strokeStyle = CANVAS.skeleton;
  context.lineWidth = 3.5;
  context.beginPath();
  context.arc(headCenter.x, headCenter.y, headRadius, 0, Math.PI * 2);
  context.fill();
  context.stroke();

  context.fillStyle = CANVAS.limbLeft;
  context.beginPath();
  context.arc(nose.x, headCenter.y - 2, 3.5, 0, Math.PI * 2);
  context.fill();

  const joints = [
    { p: lSh, c: CANVAS.limbLeft, occl: false }, { p: rSh, c: CANVAS.limbRight, occl: false },
    { p: lHip, c: CANVAS.limbLeft, occl: occlL }, { p: rHip, c: CANVAS.limbRight, occl: occlR },
    { p: lKn, c: CANVAS.limbLeft, occl: occlL }, { p: rKn, c: CANVAS.limbRight, occl: occlR },
    { p: lAnk, c: CANVAS.limbLeft, occl: occlL }, { p: rAnk, c: CANVAS.limbRight, occl: occlR }
  ];
  for (const j of joints) {
    if (j.p.v < 0.25) continue;
    context.save();
    context.globalAlpha = j.occl ? 0.45 : 1.0;
    context.fillStyle = "#FFFFFF";
    context.strokeStyle = j.c;
    context.lineWidth = 3;
    context.beginPath();
    context.arc(j.p.x, j.p.y, 5.5, 0, Math.PI * 2);
    context.fill();
    context.stroke();
    context.restore();
  }

  if (state.lastFiltL !== undefined) {
    drawAngleTag(context, lKn.x - 46, lKn.y, `左 ${state.lastFiltL.toFixed(0)}°`, occlL ? "#64748B" : CANVAS.limbLeft);
  }
  if (state.lastFiltR !== undefined) {
    drawAngleTag(context, rKn.x + 10, rKn.y, `右 ${state.lastFiltR.toFixed(0)}°`, occlR ? "#64748B" : CANVAS.limbRight);
  }

  context.restore();
}

function drawLimb(context, p1, p2, color, width, isOccluded) {
  if (p1.v < 0.2 || p2.v < 0.2) return;
  context.save();
  context.strokeStyle = color;
  context.lineWidth = width;
  if (isOccluded) {
    context.globalAlpha = 0.4;
    context.setLineDash([6, 5]);
  }
  context.beginPath();
  context.moveTo(p1.x, p1.y);
  context.lineTo(p2.x, p2.y);
  context.stroke();
  context.restore();
}

function drawAngleTag(context, x, y, text, bg) {
  context.font = "700 11px system-ui, sans-serif";
  context.fillStyle = bg;
  context.beginPath();
  context.roundRect(x, y - 10, 44, 18, 5);
  context.fill();
  context.fillStyle = "#FFFFFF";
  context.fillText(text, x + 5, y + 3);
}

function drawStatusBanner(context, w, text, color) {
  context.save();
  context.fillStyle = "rgba(255, 255, 255, 0.92)";
  context.fillRect(0, 0, w, 28);
  context.fillStyle = color;
  context.font = "700 12px system-ui, sans-serif";
  context.fillText(text, 12, 18);
  context.restore();
}

function drawPrivacyGrid(context, w, h) {
  context.strokeStyle = CANVAS.grid;
  context.lineWidth = 1;
  for (let x = 0; x < w; x += 40) {
    context.beginPath(); context.moveTo(x, 0); context.lineTo(x, h); context.stroke();
  }
  for (let y = 0; y < h; y += 40) {
    context.beginPath(); context.moveTo(0, y); context.lineTo(w, y); context.stroke();
  }
}