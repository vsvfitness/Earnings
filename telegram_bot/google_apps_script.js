// ============================================================================
// Google Apps Script: Telegram Bot Webhook для Earnings Automation
// ============================================================================
// Версия 2.4:
// • Секреты вынесены из кода в Script Properties (Настройки проекта -> Свойства скрипта):
//   TELEGRAM_BOT_TOKEN, ALLOWED_CHAT_ID, GITHUB_TOKEN, опционально GITHUB_REPO
// • Добавлена функция verifySetup() для проверки токенов прямо в редакторе GAS
// • Интерактивные инлайн-кнопки "Скачать PDF" (скачивание в 1 клик)
// • Компактный /calendar: ТИКЕР [$КАПИТАЛИЗАЦИЯ] СМАЙЛИК (☀️ / 🌑)
// • Мгновенный /calendar из кэша Google Диска (<0.2 сек)
// • Сортировка по капитализации от крупных к мелким ($5.0T, $944.3B...)
// • Контрастный смайлик луны: 🌑 (темная луна) vs ☀️ (желтое солнце)
// • Полный список всех компаний в /list аккуратным блоком
// • /get ТИКЕР — отправляет единый сводный PDF прямо в чат для NotebookLM
// • +ТИКЕР — добавляет тикер и скачивает отчёт через GitHub Actions
// • -ТИКЕР — удаляет тикер из базы и Google Диска
// • /check — запускает полную проверку всех компаний
// ============================================================================

function getScriptProp(name, fallback) {
  var val = PropertiesService.getScriptProperties().getProperty(name);
  if (val && String(val).trim()) {
    return String(val).trim();
  }
  if (fallback !== undefined) {
    return fallback;
  }
  throw new Error("Не задано свойство скрипта: " + name + " (Настройки проекта -> Свойства скрипта)");
}

function getTelegramBotToken() {
  return getScriptProp("TELEGRAM_BOT_TOKEN");
}

function getAllowedChatId() {
  return getScriptProp("ALLOWED_CHAT_ID");
}

function getGithubToken() {
  return getScriptProp("GITHUB_TOKEN");
}

function getGithubRepo() {
  return getScriptProp("GITHUB_REPO", "YOUR_GITHUB_USER/Earnings");
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return HtmlService.createHtmlOutput("OK");
    }

    var update = JSON.parse(e.postData.contents);

    // 1. Клик по интерактивной инлайн-кнопке (например, "Скачать PDF")
    if (update.callback_query) {
      handleCallbackQuery(update.callback_query);
      return HtmlService.createHtmlOutput("OK");
    }

    // 2. Обычное текстовое сообщение
    var message = update.message || update.edited_message;
    if (!message || !message.text) {
      return HtmlService.createHtmlOutput("OK");
    }

    var chatId = String(message.chat.id);
    if (chatId !== getAllowedChatId()) {
      return HtmlService.createHtmlOutput("OK");
    }

    var text = message.text.trim();
    handleCommand(chatId, text);

    return HtmlService.createHtmlOutput("OK");
  } catch (err) {
    Logger.log("doPost error: " + err.message);
    return HtmlService.createHtmlOutput("ERROR: " + err.message);
  }
}

function handleCallbackQuery(cb) {
  try {
    var chatId = String(cb.message.chat.id);
    if (chatId !== getAllowedChatId()) return;

    var callbackQueryId = cb.id;
    answerCallbackQuery(callbackQueryId);

    var data = cb.data || "";
    if (data.indexOf("get:") === 0) {
      var ticker = data.replace("get:", "").trim().toUpperCase();
      sendTelegramMessage(chatId, "🔍 Ищу готовый PDF для <b>" + ticker + "</b> на Google Диске...");
      var result = findLatestPdfOnDrive(ticker);
      if (!result) {
        sendTelegramMessage(
          chatId,
          "❌ Файлы для <b>" + ticker + "</b> не найдены на Google Диске.\n\n" +
          "Если компания новая, отправьте <code>+" + ticker + "</code>, чтобы скачать её отчёт."
        );
        return;
      }

      var caption = "📄 <b>" + ticker + " — " + result.period + "</b>\n" +
                    (result.isMerged ? "✅ Единый файл (Звонок + Отчёт)" : "📄 Транскрипция звонка");
      sendTelegramDocument(chatId, result.file.getBlob(), caption);
    }
  } catch (err) {
    Logger.log("handleCallbackQuery error: " + err.message);
  }
}

function answerCallbackQuery(id) {
  try {
    var url = "https://api.telegram.org/bot" + getTelegramBotToken() + "/answerCallbackQuery";
    UrlFetchApp.fetch(url, {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify({ callback_query_id: id }),
      muteHttpExceptions: true
    });
  } catch (e) {}
}

function handleCommand(chatId, text) {
  var upper = text.toUpperCase();

  // 1. Справка /start или /help
  if (text === "/start" || text === "/help" || upper === "HELP") {
    var helpText =
      "👋 <b>Earnings Bot Assistant v2.1</b>\n\n" +
      "Доступные команды:\n\n" +
      "📅 <b>Календарь отчетов на неделю:</b>\n" +
      "• <code>/calendar</code>\n" +
      "<i>Мгновенный календарь: тикер, капитализация и время (☀️ утро / 🌑 вечер).</i>\n\n" +
      "📥 <b>Получить PDF в чат для NotebookLM:</b>\n" +
      "• <code>/get ТИКЕР</code> (например: <code>/get AMZN</code>)\n" +
      "<i>Сводный PDF последнего квартала (Звонок + Отчёт).</i>\n\n" +
      "➕ <b>Добавить и скачать:</b>\n" +
      "• <code>+ТИКЕР</code> или <code>/add ТИКЕР</code> (например: <code>+NVDA</code>)\n" +
      "<i>Скачивает звонок, слайды, отчет, склеивает общий PDF и добавляет тикер в утренний мониторинг.</i>\n\n" +
      "📋 <b>Список отслеживаемых:</b>\n" +
      "• <code>/list</code> — показывает полный список всех компаний\n" +
      "• <code>/list ТИКЕР</code> — проверить, отслеживается ли компания\n\n" +
      "🗑 <b>Удалить из мониторинга:</b>\n" +
      "• <code>-ТИКЕР</code> или <code>/del ТИКЕР</code> (например: <code>-XYZ</code>)\n\n" +
      "🚀 <b>Внеочередная проверка:</b>\n" +
      "• <code>/check</code> — запустить проверку всего портфеля сейчас";
    sendTelegramMessage(chatId, helpText);
    return;
  }

  // 2. Календарь отчетов (/calendar)
  if (text === "/calendar" || text.indexOf("/cal") === 0) {
    // 1. Мгновенное чтение из кэша Google Диска (~0.15 сек)
    var cachedCal = getCalendarFromDrive();
    if (cachedCal) {
      sendTelegramMessage(chatId, cachedCal);
      return;
    }

    // 2. Если файла ещё нет на Диске (первый запуск), запросим live и сохраним
    sendTelegramMessage(chatId, "📅 <b>Формирую календарь отчётов ваших компаний на неделю...</b>");
    var tickersList = getTickersFromDrive();
    var calReport = fetchUpcomingEarnings(tickersList);
    saveCalendarToDrive(calReport);
    sendTelegramMessage(chatId, calReport);
    return;
  }

  // 3. Внеочередная проверка всех компаний (/check или /run)
  if (text === "/check" || text === "/run") {
    sendTelegramMessage(chatId, "🚀 <b>Запускаю внеочередную проверку всех компаний в облаке...</b>\nЭто займет 5-8 минут. По окончании я пришлю отчет.");
    dispatchGitHubWorkflow({});
    return;
  }

  // 4. Получить файл PDF прямо в чат (/get ТИКЕР)
  if (text.startsWith("/get")) {
    var getTicker = text.replace(/^\/get\s*/i, "").trim().toUpperCase();
    if (!getTicker) {
      sendTelegramMessage(chatId, "⚠️ Укажите тикер, например: <code>/get AMZN</code>");
      return;
    }

    sendTelegramMessage(chatId, "🔍 Ищу готовый PDF для <b>" + getTicker + "</b> на Google Диске...");
    var result = findLatestPdfOnDrive(getTicker);
    if (!result) {
      sendTelegramMessage(
        chatId,
        "❌ Файлы для <b>" + getTicker + "</b> не найдены на Google Диске.\n\n" +
        "Если компания новая, отправьте <code>+" + getTicker + "</code>, чтобы скачать её отчёт."
      );
      return;
    }

    var caption = "📄 <b>" + getTicker + " — " + result.period + "</b>\n" +
                  (result.isMerged ? "✅ Единый файл (Звонок + Отчёт)" : "📄 Транскрипция звонка");
    sendTelegramDocument(chatId, result.file.getBlob(), caption);
    return;
  }

  // 5. Добавить тикер (+ТИКЕР или /add ТИКЕР)
  if (text.startsWith("+") || text.startsWith("/add")) {
    var addTicker = text.replace(/^\/add\s*/i, "").replace(/^\+\s*/, "").trim().toUpperCase();
    if (!addTicker || !/^[A-Z0-9.\-]{1,10}$/.test(addTicker)) {
      sendTelegramMessage(chatId, "⚠️ Неверный формат тикера. Пример: <code>+NVDA</code> или <code>/add NVDA</code>");
      return;
    }

    sendTelegramMessage(
      chatId,
      "⏳ <b>" + addTicker + "</b>: Запустил скачивание в облаке!\n\n" +
      "Робот скачает транскрипцию, презентацию, отчет, склеит общий PDF и выгрузит на Google Диск. Как только всё будет готово, я пришлю уведомление сюда!"
    );
    dispatchGitHubWorkflow({ tickers: addTicker });
    return;
  }

  // 6. Удалить тикер (-ТИКЕР или /del ТИКЕР)
  if (text.startsWith("-") || text.startsWith("/del")) {
    var delTicker = text.replace(/^\/del\s*/i, "").replace(/^\-\s*/, "").trim().toUpperCase();
    if (!delTicker || !/^[A-Z0-9.\-]{1,10}$/.test(delTicker)) {
      sendTelegramMessage(chatId, "⚠️ Неверный формат тикера. Пример: <code>-XYZ</code> или <code>/del XYZ</code>");
      return;
    }

    sendTelegramMessage(chatId, "🗑 <b>" + delTicker + "</b>: Запустил удаление из мониторинга на GitHub и Google Диске...");
    dispatchGitHubWorkflow({ remove_tickers: delTicker });
    return;
  }

  // 7. Список / проверка тикера (/list)
  if (text.startsWith("/list")) {
    var queryTicker = text.replace(/^\/list\s*/i, "").trim().toUpperCase();
    var tickersList = getTickersFromDrive();

    if (queryTicker) {
      if (tickersList.indexOf(queryTicker) !== -1) {
        sendTelegramMessage(chatId, "✅ <b>" + queryTicker + "</b> отслеживается в базе. Можете получить файл командой <code>/get " + queryTicker + "</code>");
      } else {
        sendTelegramMessage(chatId, "❌ <b>" + queryTicker + "</b> пока нет в базе. Чтобы добавить, отправьте <code>+" + queryTicker + "</code>");
      }
      return;
    }

    var total = tickersList.length;
    var chunkSize = 8;
    var lines = [];
    for (var i = 0; i < total; i += chunkSize) {
      lines.push(tickersList.slice(i, i + chunkSize).join(", "));
    }

    sendTelegramMessage(
      chatId,
      "📋 <b>Отслеживаемые компании (" + total + "):</b>\n\n" +
      "<code>" + lines.join("\n") + "</code>\n\n" +
      "<i>Чтобы получить PDF: <code>/get ТИКЕР</code></i>\n" +
      "<i>Чтобы проверить наличие: <code>/list ТИКЕР</code></i>"
    );
    return;
  }

  // 8. Если введён просто тикер без префикса (например, NVDA)
  if (/^[A-Z]{1,5}$/.test(upper)) {
    sendTelegramMessage(
      chatId,
      "Вы написали <b>" + upper + "</b>. Что сделать?\n\n" +
      "• <code>+" + upper + "</code> — скачать и добавить в мониторинг\n" +
      "• <code>/get " + upper + "</code> — прислать готовый PDF из Google Диска"
    );
    return;
  }

  sendTelegramMessage(chatId, "Не понял команду. Отправьте <code>/help</code> для списка команд.");
}

// ----------------------------------------------------------------------------
// Вспомогательные функции
// ----------------------------------------------------------------------------

function getCalendarFromDrive() {
  try {
    var rootFolders = DriveApp.getFoldersByName("Earnings");
    if (!rootFolders.hasNext()) return null;
    var earningsFolder = rootFolders.next();
    var files = earningsFolder.getFilesByName("calendar.txt");
    if (!files.hasNext()) return null;
    var file = files.next();
    return file.getBlob().getDataAsString();
  } catch (e) {
    Logger.log("getCalendarFromDrive error: " + e.message);
    return null;
  }
}

function saveCalendarToDrive(content) {
  try {
    var rootFolders = DriveApp.getFoldersByName("Earnings");
    if (!rootFolders.hasNext()) return;
    var earningsFolder = rootFolders.next();
    var files = earningsFolder.getFilesByName("calendar.txt");
    if (files.hasNext()) {
      files.next().setContent(content);
    } else {
      earningsFolder.createFile("calendar.txt", content);
    }
  } catch (e) {
    Logger.log("saveCalendarToDrive error: " + e.message);
  }
}

function parseMarketCap(str) {
  if (!str) return 0;
  var num = Number(String(str).replace(/[$,]/g, ""));
  return isNaN(num) ? 0 : num;
}

function formatMarketCap(num) {
  if (!num || num === 0) return "";
  if (num >= 1e12) return "$" + (num / 1e12).toFixed(1) + "T";
  if (num >= 1e9) return "$" + (num / 1e9).toFixed(1) + "B";
  if (num >= 1e6) return "$" + (num / 1e6).toFixed(1) + "M";
  return "$" + num.toLocaleString();
}

function fetchUpcomingEarnings(trackedTickers) {
  var trackedSet = {};
  for (var i = 0; i < trackedTickers.length; i++) {
    trackedSet[trackedTickers[i]] = true;
  }

  var today = new Date();
  var resultLines = ["📅 <b>Календарь отчётов ваших компаний (на 7 дней):</b>\n"];
  var foundAny = false;

  var dayNames = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];

  for (var d = 0; d < 8; d++) {
    var dt = new Date(today.getTime() + d * 86400000);
    var dayOfWeek = dt.getDay();
    if (dayOfWeek === 0 || dayOfWeek === 6) continue; // пропускаем выходные

    var yyyy = dt.getFullYear();
    var mm = String(dt.getMonth() + 1).padStart(2, "0");
    var dd = String(dt.getDate()).padStart(2, "0");
    var dateStr = yyyy + "-" + mm + "-" + dd;

    try {
      var url = "https://api.nasdaq.com/api/calendar/earnings?date=" + dateStr;
      var res = UrlFetchApp.fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
          "Accept": "application/json, text/plain, */*"
        },
        muteHttpExceptions: true
      });

      if (res.getResponseCode() === 200) {
        var json = JSON.parse(res.getContentText());
        var rows = (json.data && json.data.rows) || [];
        var matches = [];
        for (var r = 0; r < rows.length; r++) {
          var sym = (rows[r].symbol || "").trim().toUpperCase();
          if (trackedSet[sym]) {
            var timeRaw = rows[r].time || "";
            var timeBadge = timeRaw.indexOf("pre") !== -1 ? " ☀️" : (timeRaw.indexOf("after") !== -1 ? " 🌑" : "");
            var capNum = parseMarketCap(rows[r].marketCap);
            var capFormatted = formatMarketCap(capNum);

            matches.push({
              sym: sym,
              capNum: capNum,
              capFormatted: capFormatted,
              timeBadge: timeBadge
            });
          }
        }

        if (matches.length > 0) {
          foundAny = true;
          // Сортировка по капитализации от большего к меньшему
          matches.sort(function(a, b) { return b.capNum - a.capNum; });

          var formattedList = [];
          for (var mIdx = 0; mIdx < matches.length; mIdx++) {
            var it = matches[mIdx];
            var capTag = it.capFormatted ? " [" + it.capFormatted + "]" : "";
            formattedList.push("  • <b>" + it.sym + "</b>" + capTag + it.timeBadge);
          }

          var label = (d === 0) ? "Сегодня" : (d === 1 ? "Завтра" : dayNames[dayOfWeek]);
          resultLines.push("📌 <b>" + dayNames[dayOfWeek] + ", " + dd + "." + mm + " (" + label + "):</b>");
          resultLines.push(formattedList.join("\n"));
          resultLines.push("");
        }
      }
    } catch (e) {
      Logger.log("Error fetching date " + dateStr + ": " + e.message);
    }
  }

  if (!foundAny) {
    return "📅 <b>Календарь отчётов (на 7 дней):</b>\n\nВ ближайшие 7 дней среди ваших отслеживаемых компаний отчетов не запланировано.";
  }

  return resultLines.join("\n").trim();
}


function findLatestPdfOnDrive(ticker) {
  var rootFolders = DriveApp.getFoldersByName("Earnings");
  if (!rootFolders.hasNext()) return null;
  var earningsFolder = rootFolders.next();

  var tickerFolders = earningsFolder.getFoldersByName(ticker);
  if (!tickerFolders.hasNext()) return null;
  var tickerFolder = tickerFolders.next();

  var qFolders = tickerFolder.getFolders();
  var quarters = [];
  while (qFolders.hasNext()) {
    var f = qFolders.next();
    quarters.push({ folder: f, name: f.getName() });
  }
  if (quarters.length === 0) return null;

  quarters.sort(function(a, b) {
    var parsePeriod = function(str) {
      var m1 = str.match(/(20\d\d)\s*Q([1-4])/i);
      if (m1) return parseInt(m1[1], 10) * 10 + parseInt(m1[2], 10);
      var m2 = str.match(/Q([1-4])\s*(20\d\d)/i);
      if (m2) return parseInt(m2[2], 10) * 10 + parseInt(m2[1], 10);
      return 0;
    };
    var diff = parsePeriod(b.name) - parsePeriod(a.name);
    if (diff !== 0) return diff;
    return b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: "base" });
  });

  var targetFolder = quarters[0].folder;
  var files = targetFolder.getFiles();
  var mergedFile = null;
  var fallbackFile = null;

  while (files.hasNext()) {
    var file = files.next();
    var fname = file.getName();
    if (fname.indexOf("_" + ticker) === 0 && fname.indexOf(".pdf") !== -1) {
      if (!mergedFile || fname.indexOf("(") !== -1 || file.getLastUpdated() > mergedFile.getLastUpdated()) {
        mergedFile = file;
      }
    }
    if (fname === "transcript.pdf") {
      fallbackFile = file;
    }
  }

  var chosen = mergedFile || fallbackFile;
  if (!chosen) return null;

  return {
    file: chosen,
    period: quarters[0].name,
    isMerged: !!mergedFile
  };
}

function getTickersFromDrive() {
  try {
    var rootFolders = DriveApp.getFoldersByName("Earnings");
    if (!rootFolders.hasNext()) return [];
    var earningsFolder = rootFolders.next();
    var files = earningsFolder.getFilesByName("tickers.txt");
    if (!files.hasNext()) return [];
    var file = files.next();
    var content = file.getBlob().getDataAsString();
    return content.split(/[\r\n,]+/).map(function(s) { return s.trim().toUpperCase(); }).filter(Boolean);
  } catch (e) {
    return [];
  }
}

function dispatchGitHubWorkflow(inputs) {
  var url = "https://api.github.com/repos/" + getGithubRepo() + "/actions/workflows/earnings-monitor.yml/dispatches";
  var payload = JSON.stringify({
    ref: "main",
    inputs: inputs || {}
  });

  var options = {
    method: "post",
    contentType: "application/json",
    headers: {
      "Authorization": "Bearer " + getGithubToken(),
      "Accept": "application/vnd.github.v3+json",
      "User-Agent": "Earnings-GAS-Bot"
    },
    payload: payload,
    muteHttpExceptions: true
  };

  try {
    var res = UrlFetchApp.fetch(url, options);
    var code = res.getResponseCode();
    if (code !== 204) {
      Logger.log("GitHub dispatch failed: HTTP " + code + " " + res.getContentText());
    }
    return code;
  } catch (err) {
    Logger.log("GitHub dispatch error: " + err.message);
    return 500;
  }
}

function sendTelegramMessage(chatId, text) {
  var url = "https://api.telegram.org/bot" + getTelegramBotToken() + "/sendMessage";
  var payload = JSON.stringify({
    chat_id: String(chatId),
    text: text,
    parse_mode: "HTML",
    disable_web_page_preview: true
  });

  UrlFetchApp.fetch(url, {
    method: "post",
    contentType: "application/json",
    payload: payload,
    muteHttpExceptions: true
  });
}

function sendTelegramDocument(chatId, fileBlob, caption) {
  var url = "https://api.telegram.org/bot" + getTelegramBotToken() + "/sendDocument";
  var payload = {
    chat_id: String(chatId),
    document: fileBlob,
    caption: caption,
    parse_mode: "HTML"
  };

  UrlFetchApp.fetch(url, {
    method: "post",
    payload: payload,
    muteHttpExceptions: true
  });
}

// Запустить один раз при необходимости обновить подсказки в меню Telegram бота:
function setupBotCommands() {
  var url = "https://api.telegram.org/bot" + getTelegramBotToken() + "/setMyCommands";
  var commands = [
    { command: "calendar", description: "Календарь отчетов ваших компаний на неделю" },
    { command: "get", description: "Получить сводный PDF в чат (/get ТИКЕР)" },
    { command: "add", description: "Добавить тикер и скачать отчёт (+ТИКЕР)" },
    { command: "del", description: "Удалить тикер из мониторинга (-ТИКЕР)" },
    { command: "list", description: "Показать все отслеживаемые тикеры" },
    { command: "check", description: "Запустить проверку всех компаний сейчас" },
    { command: "help", description: "Инструкция по командам" }
  ];

  var res = UrlFetchApp.fetch(url, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify({ commands: commands }),
    muteHttpExceptions: true
  });
  Logger.log("setupBotCommands result: " + res.getContentText());
}

// Самопроверка настроек в редакторе GAS (выберите verifySetup и нажмите Выполнить / Run):
function verifySetup() {
  var ok = true;
  var props = PropertiesService.getScriptProperties();

  function checkProp(name, required, fallback) {
    var val = props.getProperty(name);
    if (val && String(val).trim()) {
      var trimmed = String(val).trim();
      var masked = (name === "ALLOWED_CHAT_ID" || name === "GITHUB_REPO")
        ? trimmed
        : ("задан (длина " + trimmed.length + ")");
      Logger.log("✅ Script Property " + name + ": " + masked);
      return trimmed;
    }
    if (!required && fallback !== undefined) {
      Logger.log("ℹ️ Script Property " + name + ": не задан, используется по умолчанию (" + fallback + ")");
      return fallback;
    }
    Logger.log("❌ Script Property " + name + ": НЕ ЗАДАН");
    ok = false;
    return null;
  }

  var tgToken = checkProp("TELEGRAM_BOT_TOKEN", true);
  checkProp("ALLOWED_CHAT_ID", true);
  var ghToken = checkProp("GITHUB_TOKEN", true);
  var ghRepo = checkProp("GITHUB_REPO", false, "YOUR_GITHUB_USER/Earnings");

  if (tgToken) {
    try {
      var meRes = UrlFetchApp.fetch("https://api.telegram.org/bot" + tgToken + "/getMe", { muteHttpExceptions: true });
      var meJson = JSON.parse(meRes.getContentText());
      if (meRes.getResponseCode() === 200 && meJson.ok) {
        Logger.log("✅ Telegram API getMe: @" + meJson.result.username + " (id: " + meJson.result.id + ")");
      } else {
        Logger.log("❌ Telegram API getMe ошибка: HTTP " + meRes.getResponseCode() + " " + meRes.getContentText());
        ok = false;
      }

      var whRes = UrlFetchApp.fetch("https://api.telegram.org/bot" + tgToken + "/getWebhookInfo", { muteHttpExceptions: true });
      var whJson = JSON.parse(whRes.getContentText());
      if (whRes.getResponseCode() === 200 && whJson.ok) {
        var whUrl = whJson.result && whJson.result.url ? whJson.result.url : "(не установлен)";
        Logger.log("ℹ️ Telegram Webhook: " + whUrl);
      }
    } catch (e) {
      Logger.log("❌ Ошибка проверки Telegram API: " + e.message);
      ok = false;
    }
  }

  if (ghToken && ghRepo) {
    try {
      var ghUrl = "https://api.github.com/repos/" + ghRepo + "/actions/workflows/earnings-monitor.yml";
      var ghRes = UrlFetchApp.fetch(ghUrl, {
        headers: {
          "Authorization": "Bearer " + ghToken,
          "Accept": "application/vnd.github.v3+json",
          "User-Agent": "Earnings-GAS-Bot"
        },
        muteHttpExceptions: true
      });
      var ghCode = ghRes.getResponseCode();
      if (ghCode === 200) {
        Logger.log("✅ GitHub API: доступ к workflow " + ghRepo + " подтверждён (HTTP 200)");
      } else {
        Logger.log("❌ GitHub API ошибка: HTTP " + ghCode + " " + ghRes.getContentText());
        ok = false;
      }
    } catch (e) {
      Logger.log("❌ Ошибка проверки GitHub API: " + e.message);
      ok = false;
    }
  }

  if (ok) {
    Logger.log("✅ Всё настроено правильно! Можно нажимать Deploy -> Manage deployments -> New version.");
  } else {
    Logger.log("❌ Проверьте ошибки выше.");
  }
}
