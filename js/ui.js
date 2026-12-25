import { $ } from "./dom.js";
import { state } from "./state.js";
import { loadPoseModel, switchCameraStream, loadVideoFileSource, returnToLiveCamera } from "./pose.js";
import {
  startMaeCollection,
  resetDropStats,
  startJitterTest,
  resetTug,
  skipOkAndCalibrate,
  calcTugError
} from "./metrics.js";
import { toggleMockImu } from "./imu.js";
import { logGroupRow, exportReport } from "./report.js";
import {
  toggleRecording,
  exportRecordedCsv,
  exportRecordedJson
} from "./recorder.js";
import {
  triggerLlmGaitAnalysis,
  sendGaitChatMessage,
  toggleVoiceInput,
  testLlmConnection
} from "./llm.js";

export function bindUI() {
  $("modelSelect")?.addEventListener("change", (e) => loadPoseModel(e.target.value));

  $("cameraFacingSelect")?.addEventListener("change", (e) => {
    switchCameraStream(e.target.value).catch((err) => alert(`切換鏡頭失敗：${err.message}`));
  });

  $("btnStartCam")?.addEventListener("click", () => {
    switchCameraStream($("cameraFacingSelect")?.value || "user").catch((err) =>
      alert(`攝像頭啟動失敗：${err.message}`)
    );
  });

  // 圓頭粵語/普通話開關文案高亮
  $("langSwitchInput")?.addEventListener("change", (e) => {
    const isMandarin = e.target.checked;
    $("langLblHk")?.classList.toggle("active", !isMandarin);
    $("langLblCn")?.classList.toggle("active", isMandarin);
  });

  // 圓形 (!) 輔助說明氣泡點擊切換（默認隱藏，點擊展開）
  document.querySelectorAll(".info-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const tipId = btn.dataset.tip;
      const tipEl = $(tipId);
      if (!tipEl) return;
      const willShow = !tipEl.classList.contains("show");
      document.querySelectorAll(".info-pop.show").forEach((el) => el.classList.remove("show"));
      if (willShow) tipEl.classList.add("show");
    });
  });
  document.addEventListener("click", () => {
    document.querySelectorAll(".info-pop.show").forEach((el) => el.classList.remove("show"));
  });

  $("okGestureCheck")?.addEventListener("change", (e) => {
    state.okGestureEnabled = Boolean(e.target.checked);
  });
  $("btnSkipOk")?.addEventListener("click", skipOkAndCalibrate);
  $("btnResetTugTop")?.addEventListener("click", resetTug);

  $("btnCalcMae")?.addEventListener("click", startMaeCollection);
  $("btnResetDrop")?.addEventListener("click", resetDropStats);

  $("btnJitter")?.addEventListener("click", startJitterTest);
  $("btnResetTug")?.addEventListener("click", resetTug);
  $("btnCalcTugErr")?.addEventListener("click", calcTugError);

  $("btnLogNormal")?.addEventListener("click", () => logGroupRow("正常步態對照組"));
  $("btnLogDegenerated")?.addEventListener("click", () => logGroupRow("異常/跛行模擬組"));

  $("btnMockImu")?.addEventListener("click", (e) => toggleMockImu(e.currentTarget));
  $("btnExportReport")?.addEventListener("click", exportReport);

  $("btnToggleRec")?.addEventListener("click", toggleRecording);
  $("btnExportCsv")?.addEventListener("click", exportRecordedCsv);
  $("btnExportSyncJson")?.addEventListener("click", exportRecordedJson);

  $("btnManualLlm")?.addEventListener("click", () => {
    const m = state.lastMetrics || { romL: 0, romR: 0, liftSi: 0, si: 0, trunkDeg: 0 };
    triggerLlmGaitAnalysis({
      elapsedSec: state.tugFinalSec || 0,
      totalSteps: state.stepEvents?.length || 0,
      ...m
    });
  });
  $("btnTestLlm")?.addEventListener("click", () => testLlmConnection());
  $("llmLocalOnlyCheck")?.addEventListener("change", () => {
    const m = state.lastMetrics || { romL: 0, romR: 0, liftSi: 0, si: 0, trunkDeg: 0 };
    triggerLlmGaitAnalysis({
      elapsedSec: state.tugFinalSec || 0,
      totalSteps: state.stepEvents?.length || 0,
      ...m
    });
  });

  $("btnChatSend")?.addEventListener("click", () => sendGaitChatMessage());
  $("chatInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") sendGaitChatMessage();
  });
  $("btnVoiceAsk")?.addEventListener("click", toggleVoiceInput);
  document.querySelectorAll(".btn-quick-q").forEach((btn) => {
    btn.addEventListener("click", () => sendGaitChatMessage(btn.dataset.q || btn.textContent));
  });


  // 彈窗開關綁定（手機配對 / AI 報告與問答 / 詳細面板）
  const openModal = (id) => $(id)?.classList.add("open");
  const closeModal = (id) => $(id)?.classList.remove("open");
  $("btnOpenPairModal")?.addEventListener("click", () => openModal("modalPair"));
  $("btnOpenAiModal")?.addEventListener("click", () => openModal("modalAi"));
  $("btnOpenDetailModal")?.addEventListener("click", () => openModal("modalDetail"));
  $("btnQuickVoice")?.addEventListener("click", () => {
    openModal("modalAi");
    toggleVoiceInput();
  });
  document.querySelectorAll(".modal-close").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.dataset.close));
  });
  document.querySelectorAll(".modal-backdrop").forEach((bg) => {
    bg.addEventListener("click", (e) => {
      if (e.target === bg) bg.classList.remove("open");
    });
  });

  // 精細調控版（詳細面板）：導入本地視頻與切回攝像頭
  const importInput = $("importVideoInput");
  $("btnImportVideo")?.addEventListener("click", () => importInput?.click());
  importInput?.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const hasCalib = Boolean($("importVideoCalibCheck")?.checked);
    $("modalDetail")?.classList.remove("open");
    loadVideoFileSource(file, { hasCalib }).catch((err) => alert(`導入視頻失敗：${err.message}`));
    e.target.value = "";
  });
  $("btnBackToCam")?.addEventListener("click", () => {
    returnToLiveCamera().catch((err) => alert(`切回攝像頭失敗：${err.message}`));
  });
}