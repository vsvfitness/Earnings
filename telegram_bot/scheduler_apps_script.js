// ============================================================================
// Google Apps Script Scheduler: точный запуск GitHub Actions по Europe/Tallinn
// ============================================================================
// Устанавливается отдельным файлом Scheduler.gs в существующем проекте GAS.
// Не изменяет Code.gs и не требует повторного деплоя Web App вебхука.
// Использует Script Properties: GITHUB_TOKEN и GITHUB_REPO.
// ============================================================================

var SCHEDULER_TIMEZONE = "Europe/Tallinn";
var SCHEDULER_WORKFLOWS = [
  "daily-news.yml",
  "weekly-news.yml",
  "earnings-monitor.yml"
];

function getSchedulerProp(name, fallback) {
  var val = PropertiesService.getScriptProperties().getProperty(name);
  if (val && String(val).trim()) {
    return String(val).trim();
  }
  if (fallback !== undefined) {
    return fallback;
  }
  throw new Error("Не задано свойство скрипта: " + name + " (Настройки проекта -> Свойства скрипта)");
}

function getSchedulerRepo() {
  return getSchedulerProp("GITHUB_REPO", "YOUR_GITHUB_USER/Earnings");
}

function getSchedulerToken() {
  return getSchedulerProp("GITHUB_TOKEN");
}

function dispatchScheduledWorkflow(workflowFile, inputs) {
  var repo = getSchedulerRepo();
  var token = getSchedulerToken();
  var url = "https://api.github.com/repos/" + repo + "/actions/workflows/" + workflowFile + "/dispatches";
  var payload = JSON.stringify({
    ref: "main",
    inputs: inputs || {}
  });

  var res = UrlFetchApp.fetch(url, {
    method: "post",
    contentType: "application/json",
    headers: {
      "Authorization": "Bearer " + token,
      "Accept": "application/vnd.github.v3+json",
      "User-Agent": "Earnings-GAS-Scheduler"
    },
    payload: payload,
    muteHttpExceptions: true
  });

  var code = res.getResponseCode();
  if (code === 204) {
    Logger.log("✅ Dispatched " + repo + "/" + workflowFile + " (HTTP 204)");
  } else {
    Logger.log("❌ Failed to dispatch " + repo + "/" + workflowFile + ": HTTP " + code + " " + res.getContentText());
  }
  return code;
}

function triggerMorningNews() {
  // ISO weekday: 1 = Mon ... 6 = Sat, 7 = Sun (automatically follows DST in Europe/Tallinn)
  var isoDay = Utilities.formatDate(new Date(), SCHEDULER_TIMEZONE, "u");
  var workflowFile = isoDay === "7" ? "weekly-news.yml" : "daily-news.yml";
  Logger.log("⏰ triggerMorningNews (Europe/Tallinn isoDay=" + isoDay + ") -> " + workflowFile);
  return dispatchScheduledWorkflow(workflowFile, {});
}

function triggerEarningsMonitor() {
  Logger.log("⏰ triggerEarningsMonitor -> earnings-monitor.yml");
  return dispatchScheduledWorkflow("earnings-monitor.yml", {});
}

function verifySchedulerAccess() {
  var repo = getSchedulerRepo();
  var token = getSchedulerToken();
  var allOk = true;

  for (var i = 0; i < SCHEDULER_WORKFLOWS.length; i++) {
    var wf = SCHEDULER_WORKFLOWS[i];
    var url = "https://api.github.com/repos/" + repo + "/actions/workflows/" + wf;
    var res = UrlFetchApp.fetch(url, {
      headers: {
        "Authorization": "Bearer " + token,
        "Accept": "application/vnd.github.v3+json",
        "User-Agent": "Earnings-GAS-Scheduler"
      },
      muteHttpExceptions: true
    });
    var code = res.getResponseCode();
    if (code === 200) {
      Logger.log("✅ Access OK: " + repo + "/" + wf + " (HTTP 200)");
    } else {
      Logger.log("❌ Access ERROR: " + repo + "/" + wf + " (HTTP " + code + ") " + res.getContentText());
      allOk = false;
    }
  }
  return allOk;
}

function setupScheduledTriggers() {
  var ok = verifySchedulerAccess();
  if (!ok) {
    throw new Error("Не подтверждён доступ к одному или нескольким workflow в GitHub. Проверьте GITHUB_TOKEN и GITHUB_REPO.");
  }

  // Remove existing scheduler triggers idempotently (leave any unrelated triggers untouched)
  var managed = {
    triggerMorningNews: true,
    triggerEarningsMonitor: true
  };
  var existing = ScriptApp.getProjectTriggers();
  var removed = 0;
  for (var i = 0; i < existing.length; i++) {
    if (managed[existing[i].getHandlerFunction()]) {
      ScriptApp.deleteTrigger(existing[i]);
      removed++;
    }
  }
  Logger.log("ℹ️ Removed previous managed triggers: " + removed);

  // 1. Morning News Mon-Sat / Weekly Recap Sun (~07:35 Europe/Tallinn)
  ScriptApp.newTrigger("triggerMorningNews")
    .timeBased()
    .everyDays(1)
    .atHour(7)
    .nearMinute(35)
    .inTimezone(SCHEDULER_TIMEZONE)
    .create();

  // 2. Morning Earnings Monitor (~06:15 Europe/Tallinn)
  ScriptApp.newTrigger("triggerEarningsMonitor")
    .timeBased()
    .everyDays(1)
    .atHour(6)
    .nearMinute(15)
    .inTimezone(SCHEDULER_TIMEZONE)
    .create();

  // 3. Evening Earnings Monitor (~20:30 Europe/Tallinn)
  ScriptApp.newTrigger("triggerEarningsMonitor")
    .timeBased()
    .everyDays(1)
    .atHour(20)
    .nearMinute(30)
    .inTimezone(SCHEDULER_TIMEZONE)
    .create();

  Logger.log("✅ Created 3 daily triggers in timezone " + SCHEDULER_TIMEZONE + ":");
  Logger.log("   1) triggerMorningNews      @ ~07:35 (Пн–Сб Daily News / Вс Weekly Recap)");
  Logger.log("   2) triggerEarningsMonitor  @ ~06:15 (Утренняя проверка отчётов)");
  Logger.log("   3) triggerEarningsMonitor  @ ~20:30 (Вечерняя проверка отчётов)");
}
