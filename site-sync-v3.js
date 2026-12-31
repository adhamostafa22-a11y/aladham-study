(function () {
  "use strict";

  const projectUrl = "https://vsxqusdozcrafrfaqgro.supabase.co";
  const publishableKey = "sb_publishable_ISYKquanw0WlOf0U8rUYjg_51GkL6OQ";
  const authStorageKey = "aladham_supabase_admin_session_v1";
  const contentKeys = new Set([
    "aladham_teachers_v2",
    "aladham_lives_v2",
    "aladham_assessments_v2",
    "aladham_books_v2",
    "aladham_custom_lessons_v2",
    "aladham_site_config_v2",
    "aladham_notifications_v2",
    "aladham_suggestions_v2",
    "aladham_forum_v2",
  ]);
  const sharedWriteKeys = new Set([
    "aladham_forum_v2",
    "aladham_suggestions_v2",
  ]);
  const channel =
    typeof BroadcastChannel === "function"
      ? new BroadcastChannel("aladham_realtime_sync")
      : null;
  const nativeGetItem = Storage.prototype.getItem;
  const nativeSetItem = Storage.prototype.setItem;
  const nativeRemoveItem = Storage.prototype.removeItem;
  const pendingWrites = new Map();
  let writeTimer = null;
  let writeInFlight = false;
  let loadPromise = null;
  let session = readSession();
  let verifiedUserId = null;
  let lastRemoteValues = new Map();

  function readSession() {
    try {
      const value = JSON.parse(nativeGetItem.call(localStorage, authStorageKey));
      return value && typeof value.access_token === "string" ? value : null;
    } catch {
      return null;
    }
  }

  function saveSession(value) {
    session = value;
    verifiedUserId = null;
    if (value) {
      nativeSetItem.call(localStorage, authStorageKey, JSON.stringify(value));
      addLogoutButton();
    } else {
      nativeRemoveItem.call(localStorage, authStorageKey);
      removeLogoutButton();
    }
  }

  function reportError(message) {
    if (!document.body) {
      document.addEventListener("DOMContentLoaded", () => reportError(message), {
        once: true,
      });
      return;
    }
    let banner = document.getElementById("aladham-sync-status");
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "aladham-sync-status";
      banner.setAttribute("role", "status");
      banner.style.cssText =
        "position:fixed;z-index:99999;bottom:12px;right:12px;max-width:min(420px,calc(100vw - 24px));padding:10px 14px;border:1px solid #f59e0b;border-radius:12px;background:#111827;color:#fff;font:600 13px/1.6 sans-serif;box-shadow:0 8px 30px #0005";
      document.body.appendChild(banner);
    }
    banner.textContent = message;
  }

  function clearError() {
    document.getElementById("aladham-sync-status")?.remove();
  }

  async function responseJson(response) {
    const body = await response.text();
    let data = null;
    if (body) {
      try {
        data = JSON.parse(body);
      } catch {
        data = { message: body };
      }
    }
    if (!response.ok) {
      throw new Error(data?.msg || data?.message || `HTTP ${response.status}`);
    }
    return data;
  }

  async function authRequest(path, body) {
    const response = await fetch(`${projectUrl}/auth/v1/${path}`, {
      method: "POST",
      headers: {
        apikey: publishableKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    return responseJson(response);
  }

  async function validSession() {
    if (!session) return null;
    const expiresAt = Number(session.expires_at || 0);
    if (expiresAt <= Math.floor(Date.now() / 1000) + 60) {
      if (!session.refresh_token) {
        saveSession(null);
        return null;
      }
      try {
        const refreshed = await authRequest("token?grant_type=refresh_token", {
          refresh_token: session.refresh_token,
        });
        saveSession({
          ...refreshed,
          expires_at:
            Math.floor(Date.now() / 1000) + Number(refreshed.expires_in || 3600),
        });
      } catch (error) {
        saveSession(null);
        reportError("انتهت جلسة الأدمن. سجّل الدخول مرة أخرى لمزامنة التعديلات.");
        return null;
      }
    }
    if (verifiedUserId !== session.user?.id) {
      const response = await fetch(
        `${projectUrl}/rest/v1/site_admins?select=user_id&limit=1`,
        {
          headers: {
            apikey: publishableKey,
            Authorization: `Bearer ${session.access_token}`,
          },
          signal: AbortSignal.timeout(10000),
        },
      );
      const admins = await responseJson(response);
      if (!admins.length || admins[0].user_id !== session.user?.id) {
        saveSession(null);
        throw new Error("Supabase account is not authorized as a site admin");
      }
      verifiedUserId = session.user.id;
      addLogoutButton();
    }
    return session;
  }

  async function fetchRows(accessToken) {
    const headers = { apikey: publishableKey };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    const response = await fetch(
      `${projectUrl}/rest/v1/site_content?select=storage_key,value,updated_at`,
      { headers, cache: "no-store", signal: AbortSignal.timeout(10000) },
    );
    return responseJson(response);
  }

  function notifyApp(key) {
    const message = { key, ts: Date.now() };
    if (channel) channel.postMessage(message);
    window.dispatchEvent(
      new StorageEvent("storage", {
        key,
        newValue: nativeGetItem.call(localStorage, key),
        storageArea: localStorage,
      }),
    );
  }

  function publicNotifications(value) {
    return Array.isArray(value)
      ? value.filter((notification) => notification?.type === "global")
      : [];
  }

  function privateNotifications(value) {
    return Array.isArray(value)
      ? value.filter((notification) => notification?.type !== "global")
      : [];
  }

  const knownEventIds = new Set();
  let eventPollInFlight = false;
  let initialEventLoad = true;
  let pdfUrlsCache = readPdfUrls();

  function readPdfUrls() {
    try {
      return JSON.parse(nativeGetItem.call(localStorage, "aladham_pdf_urls_v1")) || {};
    } catch {
      return {};
    }
  }

  function savePdfUrls() {
    nativeSetItem.call(localStorage, "aladham_pdf_urls_v1", JSON.stringify(pdfUrlsCache));
  }

  async function openPdfDatabase() {
    if (!window.indexedDB) return null;
    return new Promise((resolve, reject) => {
      const request = window.indexedDB.open("aladham_pdf_library", 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains("pdfs")) {
          request.result.createObjectStore("pdfs");
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function cacheRemotePdf(pdfBlobId, pdfUrl) {
    if (!pdfBlobId || !pdfUrl) return;
    try {
      const db = await openPdfDatabase();
      if (!db) return;
      const check = new Promise((resolve) => {
        const request = db
          .transaction("pdfs", "readonly")
          .objectStore("pdfs")
          .get(pdfBlobId);
        request.onsuccess = () => resolve(request.result instanceof Blob);
        request.onerror = () => resolve(false);
      });
      if (await check) return;
      const response = await fetch(pdfUrl, { signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      await new Promise((resolve, reject) => {
        const transaction = db.transaction("pdfs", "readwrite");
        transaction.objectStore("pdfs").put(blob, pdfBlobId);
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
      });
    } catch (error) {
      console.error("Could not cache remote PDF:", error.message);
    }
  }
 function showAdminEvent(event) {
    if (!event?.event_type) return;
    if (
      event.event_type !== "student_registered" &&
      event.event_type !== "qr_scanned" &&
      event.event_type !== "cheat_detected"
    ) {
      return; // تجاهل أي حدث غير معروف عشان ما يتسجلش كغش بالغلط
    }

    const toast = document.createElement("div");
    toast.setAttribute("role", "alert");
    toast.style.cssText =
      "position:fixed;z-index:100001;top:80px;left:20px;max-width:min(380px,calc(100vw - 40px));padding:14px 16px;border:2px solid #ef4444;border-radius:14px;background:#450a0a;color:#fff;font:700 14px/1.7 Cairo,Arial,sans-serif;box-shadow:0 16px 50px #0008";

    if (event.event_type === "student_registered") {
      toast.textContent = `تسجيل طالب جديد: ${event.payload?.name || "طالب"} (${event.payload?.email || ""})`;
      toast.style.borderColor = "#22c55e";
      toast.style.background = "#052e16";
    } else if (event.event_type === "qr_scanned") {
      toast.textContent = `تم فتح QR أثناء الامتحان: ${event.payload?.studentEmail || "طالب"} — ${event.payload?.examTitle || "امتحان"} — السؤال ${event.payload?.question || ""}`;
      toast.style.borderColor = "#f59e0b";
      toast.style.background = "#451a03";
    } else {
      toast.textContent = `تنبيه غش: ${event.payload?.studentName || "طالب"} — ${event.payload?.examTitle || "امتحان"} — ${event.payload?.source || ""}`;
    }

    document.body?.appendChild(toast);
    setTimeout(() => toast.remove(), 9000);
    try {
      if ("Notification" in window && Notification.permission === "granted") {
        new Notification(
          event.event_type === "student_registered"
            ? "تسجيل طالب جديد"
            : event.event_type === "qr_scanned"
              ? "تم فتح QR"
              : "تنبيه غش جديد",
          {
            body:
              event.event_type === "student_registered"
                ? `${event.payload?.name || "طالب"} (${event.payload?.email || ""})`
                : event.event_type === "qr_scanned"
                  ? `${event.payload?.studentEmail || "طالب"} فتح QR في ${event.payload?.examTitle || "امتحان"}`
                  : `${event.payload?.studentName || "طالب"} رصد غش في ${event.payload?.examTitle || "امتحان"}`,
            tag: `admin-event-${event.id}`,
          },
        );
      }
    } catch {
      console.error("Could not display admin activity notification.");
    }
  }


  function mergeAdminEvents(events) {
    let cheating = null;
    let students = null;
    for (const event of events) {
      if (!event?.id || knownEventIds.has(event.id)) continue;
      knownEventIds.add(event.id);
      if (event.event_type === "cheat_detected") {
        cheating ||= JSON.parse(
          nativeGetItem.call(localStorage, "aladham_cheating_v2") || "[]",
        );
        if (!cheating.some((row) => String(row.id) === String(event.payload.id))) {
          cheating.unshift(event.payload);
        }
      } else if (event.event_type === "qr_scanned") {
        cheating ||= JSON.parse(
          nativeGetItem.call(localStorage, "aladham_cheating_v2") || "[]",
        );
        if (!cheating.some((row) => String(row.id) === String(event.id))) {
          cheating.unshift({
            id: event.id,
            studentEmail: event.payload.studentEmail,
            studentName: event.payload.studentName,
            examTitle: event.payload.examTitle,
            source: `فتح QR السؤال ${event.payload.question || ""}`,
            timestamp: event.created_at,
            eventType: "qr_scanned",
          });
        }
      } else if (event.event_type === "student_registered") {
        students ||= JSON.parse(
          nativeGetItem.call(localStorage, "aladham_students_v2") || "{}",
        );
        const key = String(event.payload.email || "").toLowerCase();
        if (key && !students[key]) students[key] = event.payload;
      }
     const eventTime = new Date(event.created_at || 0).getTime();
const isFresh = !isNaN(eventTime) && Date.now() - eventTime < 30000;
if (!initialEventLoad && isFresh && isAdminAuthenticated()) showAdminEvent(event);
    }
    if (cheating) {
      nativeSetItem.call(localStorage, "aladham_cheating_v2", JSON.stringify(cheating));
      notifyApp("aladham_cheating_v2");
    }
    if (students) {
      nativeSetItem.call(localStorage, "aladham_students_v2", JSON.stringify(students));
      notifyApp("aladham_students_v2");
    }
    initialEventLoad = false;
  }

  async function pollAdminEvents() {
    if (eventPollInFlight) return;
    eventPollInFlight = true;
    try {
      if (!(await validSession())) return;
      const response = await fetch(
        `${projectUrl}/rest/v1/site_admin_events?select=id,event_type,payload,created_at&order=created_at.desc&limit=100`,
        {
          headers: {
            apikey: publishableKey,
            Authorization: `Bearer ${session.access_token}`,
          },
          cache: "no-store",
          signal: AbortSignal.timeout(10000),
        },
      );
      mergeAdminEvents(await responseJson(response));
    } catch (error) {
      console.error("Admin event polling failed:", error.message);
    } finally {
      eventPollInFlight = false;
    }
  }

  async function writeAdminEvent(eventType, payload) {
    try {
      const response = await fetch(`${projectUrl}/rest/v1/site_admin_events`, {
        method: "POST",
        headers: {
          apikey: publishableKey,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify({
          id: crypto.randomUUID(),
          event_type: eventType,
          payload,
        }),
        signal: AbortSignal.timeout(10000),
      });
      await responseJson(response);
    } catch (error) {
      console.error("Could not send admin activity event:", error.message);
      reportError("تعذّر إرسال تنبيه النشاط إلى لوحة الأدمن.");
    }
  }

  function reportQrOpen() {
    const parameters = new URLSearchParams(window.location.search);
    if (parameters.get("scan") !== "1") return;
    const payload = {
      studentEmail: String(parameters.get("e") || "").slice(0, 254),
      studentName: String(parameters.get("n") || "طالب").slice(0, 120),
      examTitle: String(parameters.get("exam") || "").slice(0, 200),
      question: Number(parameters.get("q") || 0),
      scannedAt: new Date().toISOString(),
    };
    window.history.replaceState(
      null,
      document.title,
      `${window.location.pathname}${window.location.hash}`,
    );
    writeAdminEvent("qr_scanned", payload);
  }

  function captureAdminEvents(key, rawValue, previousValue) {
    if (key !== "aladham_students_v2" && key !== "aladham_cheating_v2") return;
    try {
      const next = JSON.parse(rawValue);
      const previous = previousValue ? JSON.parse(previousValue) : key === "aladham_students_v2" ? {} : [];
      if (key === "aladham_students_v2") {
        for (const [email, student] of Object.entries(next)) {
          if (previous[email]) continue;
          const payload = {
            email: String(student.email || email).slice(0, 254),
            name: String(student.name || "طالب").slice(0, 120),
            grade: String(student.grade || "").slice(0, 40),
            createdAt: student.createdAt || new Date().toISOString(),
          };
          writeAdminEvent("student_registered", payload);
        }
      } else {

      }
    } catch (error) {
      console.error("Could not create admin activity event:", error.message);
    }
  }

  function applyRows(rows) {
    const nextValues = new Map();
    let booksRows = null;
    for (const row of rows) {
      if (!contentKeys.has(row.storage_key)) continue;
      if (pendingWrites.has(row.storage_key)) continue;
      const serialized = JSON.stringify(row.value);
      nextValues.set(row.storage_key, serialized);
      if (lastRemoteValues.get(row.storage_key) !== serialized) {
        const value =
          row.storage_key === "aladham_notifications_v2"
            ? [
                ...publicNotifications(row.value),
                ...privateNotifications(
                  JSON.parse(
                    nativeGetItem.call(localStorage, row.storage_key) || "[]",
                  ),
                ),
              ]
            : row.value;
        nativeSetItem.call(localStorage, row.storage_key, JSON.stringify(value));
        notifyApp(row.storage_key);
      }
      if (row.storage_key === "aladham_books_v2") booksRows = row.value;
      if (row.storage_key === "aladham_custom_lessons_v2") {
        const lessonLists = Object.values(row.value || {}).filter(Array.isArray);
        for (const lesson of lessonLists.flat()) {
          if (lesson?.summaryBlobId && lesson?.summaryUrl) {
            pdfUrlsCache[String(lesson.summaryBlobId)] = lesson.summaryUrl;
            cacheRemotePdf(lesson.summaryBlobId, lesson.summaryUrl);
          }
        }
        savePdfUrls();
      }
    }
    lastRemoteValues = nextValues;
    if (Array.isArray(booksRows)) {
      for (const book of booksRows) {
        if (book?.pdfBlobId && book?.pdfUrl) {
          pdfUrlsCache[book.pdfBlobId] = book.pdfUrl;
          cacheRemotePdf(book.pdfBlobId, book.pdfUrl);
        }
      }
      savePdfUrls();
    }
  }

  function loadRemote() {
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
      try {
        let accessToken = null;
        try {
          accessToken = (await validSession())?.access_token || null;
        } catch {
          accessToken = null;
        }
        const rows = await fetchRows(accessToken);
        if (
          accessToken &&
          !rows.some((row) => row.storage_key === "aladham_notifications_v2")
        ) {
          const localValue = nativeGetItem.call(
            localStorage,
            "aladham_notifications_v2",
          );
          if (localValue) {
            const notifications = publicNotifications(JSON.parse(localValue));
            if (notifications.length) {
              await writeRows([
                { storage_key: "aladham_notifications_v2", value: notifications },
              ]);
              rows.push({
                storage_key: "aladham_notifications_v2",
                value: notifications,
              });
            }
          }
        }
        applyRows(rows);
        clearError();
        return true;
      } catch (error) {
        reportError("تعذّر تحميل محتوى الموقع من Supabase. سيظهر المحتوى المحفوظ على هذا الجهاز.");
        console.error("Supabase content read failed:", error.message);
        return false;
      } finally {
        loadPromise = null;
      }
    })();
    return loadPromise;
  }

  async function writeRows(rows) {
    if (rows.length === 0) return;
    let currentSession = null;
    try {
      currentSession = await validSession();
    } catch {
      currentSession = null;
    }
    const preparedRows = rows.map((row) =>
      row.storage_key === "aladham_notifications_v2"
        ? { ...row, value: publicNotifications(row.value) }
        : row,
    );
    const sharedRows = preparedRows.filter((row) =>
      sharedWriteKeys.has(row.storage_key),
    );
    const adminRows = preparedRows.filter(
      (row) => !sharedWriteKeys.has(row.storage_key),
    );
    const writeGroup = async (group, requireAdmin) => {
      if (group.length === 0) return;
      if (requireAdmin && !currentSession) {
        throw new Error("Admin session is not available");
      }
      const headers = {
        apikey: publishableKey,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      };
      if (requireAdmin) {
        headers.Authorization = `Bearer ${currentSession.access_token}`;
      }
      const response = await fetch(
        `${projectUrl}/rest/v1/site_content?on_conflict=storage_key`,
        {
          method: "POST",
          headers,
          body: JSON.stringify(group),
          signal: AbortSignal.timeout(10000),
        },
      );
      await responseJson(response);
      for (const row of group) {
        lastRemoteValues.set(row.storage_key, JSON.stringify(row.value));
      }
    };
    await writeGroup(sharedRows, false);
    await writeGroup(adminRows, true);
    clearError();
  }

  async function uploadVideo(file) {
    if (file.size > 50 * 1024 * 1024) {
      throw new Error("Video files must be 50 MB or smaller");
    }
    const extension = file.name.includes(".")
      ? file.name.split(".").pop().replace(/[^a-zA-Z0-9]/g, "").slice(0, 8)
      : "mp4";
    const acceptedExtensions = new Set([
      "mp4",
      "m4v",
      "mov",
      "webm",
      "3gp",
      "ogv",
      "mkv",
    ]);
    if (!file.type.startsWith("video/") && !acceptedExtensions.has(extension.toLowerCase())) {
      throw new Error("Choose a video file");
    }
    const currentSession = await validSession();
    if (!currentSession) throw new Error("Admin session is not available");
    const objectPath = `videos/${crypto.randomUUID()}.${extension || "mp4"}`;
    const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
    const response = await fetch(
      `${projectUrl}/storage/v1/object/site-videos/${encodedPath}`,
      {
        method: "POST",
        headers: {
          apikey: publishableKey,
          Authorization: `Bearer ${currentSession.access_token}`,
          "Content-Type": file.type || "application/octet-stream",
        },
        body: file,
        signal: AbortSignal.timeout(180000),
      },
    );
    await responseJson(response);
    return `${projectUrl}/storage/v1/object/public/site-videos/${encodedPath}`;
  }

  async function uploadPdf(file, pdfBlobId) {
    if (file.size > 25 * 1024 * 1024) {
      throw new Error("PDF files must be 25 MB or smaller");
    }
    if (
      file.type !== "application/pdf" &&
      !file.name.toLowerCase().endsWith(".pdf")
    ) {
      throw new Error("Choose a PDF file");
    }
    const currentSession = await validSession();
    if (!currentSession) throw new Error("Admin session is not available");
    const safeId =
      String(pdfBlobId || crypto.randomUUID()).replace(/[^a-zA-Z0-9_-]/g, "") ||
      crypto.randomUUID();
    const objectPath = `pdfs/${safeId}.pdf`;
    const encodedPath = objectPath
      .split("/")
      .map(encodeURIComponent)
      .join("/");
    const response = await fetch(
      `${projectUrl}/storage/v1/object/site-pdfs/${encodedPath}`,
      {
        method: "POST",
        headers: {
          apikey: publishableKey,
          Authorization: `Bearer ${currentSession.access_token}`,
          "Content-Type": "application/pdf",
        },
        body: file,
        signal: AbortSignal.timeout(180000),
      },
    );
    await responseJson(response);
    return `${projectUrl}/storage/v1/object/public/site-pdfs/${encodedPath}`;
  }

  function attachPdfUploadSync() {
    if (!window.IDBObjectStore?.prototype?.put) return;
    const prototype = window.IDBObjectStore.prototype;
    if (prototype.put.__aladhamSyncPatched) return;
    const nativePut = prototype.put;
    prototype.put = function (value, key) {
      const request = nativePut.call(this, value, key);
      if (
        this.name === "pdfs" &&
        value instanceof Blob &&
        value.type === "application/pdf" &&
        isAdminAuthenticated()
      ) {
        uploadPdf(value, key)
          .then((pdfUrl) => {
            pdfUrlsCache[String(key)] = pdfUrl;
            savePdfUrls();
            const raw = nativeGetItem.call(localStorage, "aladham_books_v2");
            if (raw) {
              const books = JSON.parse(raw);
              if (Array.isArray(books)) {
                let changed = false;
                for (const book of books) {
                  if (String(book.pdfBlobId || book.id) === String(key)) {
                    book.pdfBlobId = String(key);
                    book.pdfUrl = pdfUrl;
                    changed = true;
                  }
                }
                if (changed) {
                  nativeSetItem.call(
                    localStorage,
                    "aladham_books_v2",
                    JSON.stringify(books),
                  );
                  queueWrite("aladham_books_v2", JSON.stringify(books));
                  notifyApp("aladham_books_v2");
                }
              }
            }
            const lessonsRaw = nativeGetItem.call(
              localStorage,
              "aladham_custom_lessons_v2",
            );
            if (lessonsRaw) {
              const lessonLists = JSON.parse(lessonsRaw);
              let lessonsChanged = false;
              for (const lessons of Object.values(lessonLists || {})) {
                if (!Array.isArray(lessons)) continue;
                for (const lesson of lessons) {
                  if (String(lesson.summaryBlobId) === String(key)) {
                    lesson.summaryUrl = pdfUrl;
                    lessonsChanged = true;
                  }
                }
              }
              if (lessonsChanged) {
                nativeSetItem.call(
                  localStorage,
                  "aladham_custom_lessons_v2",
                  JSON.stringify(lessonLists),
                );
                queueWrite(
                  "aladham_custom_lessons_v2",
                  JSON.stringify(lessonLists),
                );
                notifyApp("aladham_custom_lessons_v2");
              }
            }
          })
          .catch((error) => {
            reportError(
              "تعذّر رفع ملف PDF إلى Supabase. سيعمل الملف على هذا الجهاز فقط.",
            );
            console.error("Supabase PDF upload failed:", error.message);
          });
      }
      return request;
    };
    prototype.put.__aladhamSyncPatched = true;
  }

  function attachVideoUploaders() {
    if (!isAdminAuthenticated()) return;
    const videoInputs = document.querySelectorAll('input[type="url"]');
    for (const input of videoInputs) {
      if (!input.placeholder.includes("رابط الفيديو")) continue;
      if (input.dataset.aladhamUploader) continue;
      input.dataset.aladhamUploader = "true";
      const wrapper = document.createElement("div");
      wrapper.style.cssText =
        "display:flex;align-items:center;gap:8px;margin-top:8px;flex-wrap:wrap";
      const fileInput = document.createElement("input");
      fileInput.type = "file";
      fileInput.accept = "video/*,.mp4,.m4v,.mov,.webm,.3gp,.ogv,.mkv";
      fileInput.hidden = true;
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "أو ارفع فيديو من الجهاز (حتى 50 MB)";
      button.style.cssText =
        "padding:8px 12px;border:1px solid #7c3aed;border-radius:10px;background:#7c3aed;color:white;font:600 12px Cairo,Arial,sans-serif;cursor:pointer";
      const status = document.createElement("span");
      status.setAttribute("role", "status");
      status.style.cssText = "font:12px/1.5 Cairo,Arial,sans-serif;color:#475569";
      button.addEventListener("click", () => fileInput.click());
      fileInput.addEventListener("change", async () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        button.disabled = true;
        status.textContent = "جارٍ رفع الفيديو...";
        try {
          const publicUrl = await uploadVideo(file);
          const valueSetter = Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            "value",
          ).set;
          valueSetter.call(input, publicUrl);
          input.dispatchEvent(new Event("input", { bubbles: true }));
          status.textContent = "تم الرفع. احفظ الفيديو من لوحة الأدمن.";
        } catch (error) {
          status.textContent =
            error.message === "Video files must be 50 MB or smaller"
              ? "حجم الفيديو أكبر من 50 MB؛ استخدم رابطًا خارجيًا."
              : error.message === "Choose a video file"
                ? "اختر ملف فيديو صالحًا."
                : "فشل الرفع. تحقق من إعداد Supabase وحاول مرة أخرى.";
          console.error("Supabase video upload failed:", error.message);
        } finally {
          button.disabled = false;
          fileInput.value = "";
        }
      });
      wrapper.append(fileInput, button, status);
      input.insertAdjacentElement("afterend", wrapper);
    }
  }

  async function flushWrites() {
    writeTimer = null;
    if (writeInFlight || pendingWrites.size === 0) return;
    writeInFlight = true;
    const snapshot = [...pendingWrites].map(([storage_key, value]) => ({
      storage_key,
      value,
    }));
    let retryDelay = 250;
    try {
      await writeRows(snapshot);
      for (const row of snapshot) {
        if (
          JSON.stringify(pendingWrites.get(row.storage_key)) ===
          JSON.stringify(row.value)
        ) {
          pendingWrites.delete(row.storage_key);
        }
      }
      clearError();
    } catch (error) {
      retryDelay = 5000;
      reportError("تعذّر حفظ التعديل في Supabase. سيُعاد المحاولة تلقائيًا.");
      console.error("Supabase content write failed:", error.message);
    } finally {
      writeInFlight = false;
      if (pendingWrites.size) writeTimer = setTimeout(flushWrites, retryDelay);
    }
  }

  function queueWrite(key, rawValue) {
    if (!contentKeys.has(key)) return;
    try {
      pendingWrites.set(key, JSON.parse(rawValue));
    } catch {
      reportError("تعذّر حفظ التعديل: بيانات المحتوى غير صالحة.");
      return;
    }
    if (writeTimer) clearTimeout(writeTimer);
    writeTimer = setTimeout(flushWrites, 250);
  }

  Storage.prototype.setItem = function (key, value) {
    const stringKey = String(key);
    let nextValue = String(value);
    const previousValue =
      this === localStorage ? nativeGetItem.call(this, stringKey) : null;
    if (this === localStorage && stringKey === "aladham_books_v2") {
      try {
        const books = JSON.parse(nextValue);
        if (Array.isArray(books)) {
          for (const book of books) {
            const pdfBlobId = String(book?.pdfBlobId || book?.id || "");
            if (pdfBlobId && pdfUrlsCache[pdfBlobId]) {
              book.pdfBlobId = pdfBlobId;
              book.pdfUrl = pdfUrlsCache[pdfBlobId];
            }
          }
          nextValue = JSON.stringify(books);
        }
      } catch {
        reportError("تعذّر تجهيز قائمة ملفات PDF للمزامنة.");
      }
    }
    if (this === localStorage && stringKey === "aladham_custom_lessons_v2") {
      try {
        const lessonLists = JSON.parse(nextValue);
        for (const lessons of Object.values(lessonLists || {})) {
          if (!Array.isArray(lessons)) continue;
          for (const lesson of lessons) {
            const pdfBlobId = String(lesson?.summaryBlobId || "");
            if (pdfBlobId && pdfUrlsCache[pdfBlobId]) {
              lesson.summaryUrl = pdfUrlsCache[pdfBlobId];
            }
          }
        }
        nextValue = JSON.stringify(lessonLists);
      } catch {
        reportError("تعذّر تجهيز ملفات ملخصات الفيديو للمزامنة.");
      }
    }
    nativeSetItem.call(this, stringKey, nextValue);
    if (this === localStorage) {
      queueWrite(stringKey, nextValue);
      captureAdminEvents(stringKey, nextValue, previousValue);
    }
  };

  async function seedMissingRows() {
    const rows = await fetchRows(session.access_token);
    const present = new Set(rows.map((row) => row.storage_key));
    const missing = [];
    for (const key of contentKeys) {
      if (present.has(key)) continue;
      const rawValue = nativeGetItem.call(localStorage, key);
      if (rawValue === null) continue;
      try {
        missing.push({ storage_key: key, value: JSON.parse(rawValue) });
      } catch {
        console.error(`Skipped invalid local site content for ${key}.`);
      }
    }
  
if (missing.length) await writeRows(missing);
} 
    function createLoginDialog() {
    const backdrop = document.createElement("div");
    backdrop.id = "aladham-admin-login";
    backdrop.style.cssText =
      "position:fixed;inset:0;z-index:100000;display:grid;place-items:center;padding:20px;background:#020617dd;backdrop-filter:blur(8px);font-family:Cairo,Arial,sans-serif";
    backdrop.innerHTML = `
      <form style="box-sizing:border-box;width:min(420px,100%);padding:24px;border:1px solid #475569;border-radius:20px;background:#0f172a;color:#fff;box-shadow:0 20px 60px #0008" dir="rtl">
        <h2 style="margin:0 0 8px;font-size:20px">دخول الأدمن</h2>
        <p style="margin:0 0 18px;color:#cbd5e1;font-size:14px">سجّل الدخول بحساب الأدمن في Supabase لإدارة محتوى الموقع.</p>
        <label style="display:block;margin:12px 0 6px;font-size:13px">البريد الإلكتروني</label>
        <input name="email" type="email" autocomplete="username" required style="box-sizing:border-box;width:100%;padding:11px;border:1px solid #64748b;border-radius:10px;background:#1e293b;color:#fff">
        <label style="display:block;margin:12px 0 6px;font-size:13px">كلمة المرور</label>
        <input name="password" type="password" autocomplete="current-password" required style="box-sizing:border-box;width:100%;padding:11px;border:1px solid #64748b;border-radius:10px;background:#1e293b;color:#fff">
        <button type="button" data-recover style="margin-top:12px;padding:0;border:0;background:transparent;color:#c4b5fd;font:600 13px Cairo,Arial,sans-serif;cursor:pointer">نسيت كلمة المرور؟</button>
        <p data-error role="alert" style="min-height:20px;margin:10px 0;color:#fca5a5;font-size:13px"></p>
        <div style="display:flex;gap:8px">
          <button type="button" data-cancel style="flex:1;padding:11px;border:0;border-radius:10px;background:#334155;color:#fff;cursor:pointer">إلغاء</button>
          <button type="submit" style="flex:1;padding:11px;border:0;border-radius:10px;background:#f59e0b;color:#111827;font-weight:700;cursor:pointer">دخول</button>
        </div>
      </form>`;
    document.body.appendChild(backdrop);
    backdrop.querySelector("[data-cancel]").addEventListener("click", () => backdrop.remove());
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) backdrop.remove();
    });
    return backdrop;
  }

  function showRecoveryDialog() {
    const hash = window.location.hash;
    if (!hash) return;
    const parameters = new URLSearchParams(hash.slice(1));
    const type = parameters.get("type");
    const accessToken = parameters.get("access_token");
    if (!accessToken || !["invite", "recovery"].includes(type)) return;

    const backdrop = document.createElement("div");
    backdrop.id = "aladham-password-recovery";
    backdrop.style.cssText =
      "position:fixed;inset:0;z-index:100001;display:grid;place-items:center;padding:20px;background:#020617dd;backdrop-filter:blur(8px);font-family:Cairo,Arial,sans-serif";
    backdrop.innerHTML = `
      <form style="box-sizing:border-box;width:min(420px,100%);padding:24px;border:1px solid #475569;border-radius:20px;background:#0f172a;color:#fff;box-shadow:0 20px 60px #0008" dir="rtl">
        <h2 style="margin:0 0 8px;font-size:20px">تعيين كلمة مرور الأدمن</h2>
        <p style="margin:0 0 18px;color:#cbd5e1;font-size:14px">اختر كلمة مرور جديدة لحساب Supabase.</p>
        <label style="display:block;margin:12px 0 6px;font-size:13px">كلمة المرور الجديدة</label>
        <input name="password" type="password" autocomplete="new-password" minlength="8" required style="box-sizing:border-box;width:100%;padding:11px;border:1px solid #64748b;border-radius:10px;background:#1e293b;color:#fff">
        <label style="display:block;margin:12px 0 6px;font-size:13px">تأكيد كلمة المرور</label>
        <input name="confirm" type="password" autocomplete="new-password" minlength="8" required style="box-sizing:border-box;width:100%;padding:11px;border:1px solid #64748b;border-radius:10px;background:#1e293b;color:#fff">
        <p data-error role="alert" style="min-height:20px;margin:10px 0;color:#fca5a5;font-size:13px"></p>
        <button type="submit" style="width:100%;padding:11px;border:0;border-radius:10px;background:#f59e0b;color:#111827;font-weight:700;cursor:pointer">حفظ كلمة المرور</button>
      </form>`;
    document.body.appendChild(backdrop);
    const form = backdrop.querySelector("form");
    const errorBox = backdrop.querySelector("[data-error]");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const values = new FormData(form);
      const password = String(values.get("password"));
      if (password !== String(values.get("confirm"))) {
        errorBox.textContent = "كلمتا المرور غير متطابقتين.";
        return;
      }
      const submit = form.querySelector('button[type="submit"]');
      submit.disabled = true;
      submit.textContent = "جارٍ الحفظ...";
      try {
        const response = await fetch(`${projectUrl}/auth/v1/user`, {
          method: "PUT",
          headers: {
            apikey: publishableKey,
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ password }),
          signal: AbortSignal.timeout(10000),
        });
        await responseJson(response);
        window.history.replaceState(
          null,
          document.title,
          `${window.location.pathname}${window.location.search}`,
        );
        form.remove();
        const success = document.createElement("p");
        success.textContent =
          "تم حفظ كلمة المرور. أغلق هذه النافذة ثم سجّل الدخول من زر لوحة الأدمن.";
        success.style.cssText = "margin:0;color:#d1fae5;font:600 15px/1.8 Cairo,Arial,sans-serif";
        backdrop.appendChild(success);
        const close = document.createElement("button");
        close.type = "button";
        close.textContent = "إغلاق";
        close.style.cssText =
          "margin-top:16px;padding:10px 18px;border:0;border-radius:10px;background:#334155;color:#fff;cursor:pointer";
        close.addEventListener("click", () => backdrop.remove());
        backdrop.appendChild(close);
      } catch (error) {
        errorBox.textContent =
          "الرابط منتهي أو غير صالح. اطلب رسالة دعوة أو استعادة جديدة.";
        console.error("Supabase password update failed:", error.message);
      } finally {
        if (submit.isConnected) {
          submit.disabled = false;
          submit.textContent = "حفظ كلمة المرور";
        }
      }
    });
  }

  async function signInAndOpen(button) {
    if (document.getElementById("aladham-admin-login")) return;
    const dialog = createLoginDialog();
    const form = dialog.querySelector("form");
    const errorBox = dialog.querySelector("[data-error]");
    const recoverButton = dialog.querySelector("[data-recover]");
    recoverButton.addEventListener("click", async () => {
      const email = String(new FormData(form).get("email") || "").trim();
      if (!email) {
        errorBox.textContent = "اكتب البريد الإلكتروني أولًا.";
        return;
      }
      recoverButton.disabled = true;
      errorBox.textContent = "";
      try {
        const redirectTo = `${window.location.origin}${window.location.pathname}${window.location.search}`;
        await authRequest(
          `recover?redirect_to=${encodeURIComponent(redirectTo)}`,
          { email },
        );
        errorBox.style.color = "#a7f3d0";
        errorBox.textContent =
          "لو الحساب موجود، هتوصلك رسالة فيها رابط آمن لتعيين كلمة مرور جديدة.";
      } catch (error) {
        errorBox.style.color = "#fca5a5";
        errorBox.textContent = "تعذّر إرسال الرابط. حاول بعد قليل.";
        console.error("Supabase password recovery request failed:", error.message);
      } finally {
        recoverButton.disabled = false;
      }
    });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const submit = form.querySelector('button[type="submit"]');
      submit.disabled = true;
      submit.textContent = "جارٍ التحقق...";
      errorBox.textContent = "";
      try {
        const values = new FormData(form);
        const result = await authRequest("token?grant_type=password", {
          email: String(values.get("email")).trim(),
          password: String(values.get("password")),
        });
        saveSession({
          ...result,
          expires_at: Math.floor(Date.now() / 1000) + Number(result.expires_in || 3600),
        });
        if (!(await validSession())) {
          throw new Error("Supabase admin account verification failed");
        }
        await seedMissingRows();
        if (!(await loadRemote())) {
          throw new Error("Supabase content could not be loaded");
        }
        await pollAdminEvents();
        dialog.remove();
        button.click();
      } catch (error) {
        errorBox.textContent = "تعذّر تسجيل الدخول أو مزامنة المحتوى. راجع البريد وكلمة المرور وإعداد Supabase.";
        console.error("Supabase admin sign-in failed:", error.message);
      } finally {
        if (submit.isConnected) {
          submit.disabled = false;
          submit.textContent = "دخول";
        }
      }
    });
  }

  function addLogoutButton() {
    if (document.getElementById("aladham-admin-logout")) return;
    if (!document.body) {
      document.addEventListener("DOMContentLoaded", addLogoutButton, { once: true });
      return;
    }
    const button = document.createElement("button");
    button.id = "aladham-admin-logout";
    button.type = "button";
    button.textContent = "خروج الأدمن";
    button.style.cssText =
      "position:fixed;z-index:99998;top:12px;left:12px;padding:8px 12px;border:1px solid #f59e0b;border-radius:10px;background:#111827;color:#fff;font:600 12px Cairo,Arial,sans-serif;cursor:pointer";
    button.addEventListener("click", () => {
      if (window.confirm("هل تريد تسجيل الخروج من لوحة الأدمن؟")) {
        saveSession(null);
        window.location.reload();
      }
    });
    document.body.appendChild(button);
  }

  function removeLogoutButton() {
    document.getElementById("aladham-admin-logout")?.remove();
  }

  function isAdminAuthenticated() {
    return Boolean(
      session &&
        verifiedUserId === session.user?.id &&
        Number(session.expires_at || 0) > Date.now() / 1000,
    );
  }

  document.addEventListener(
    "click",
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const button = target?.closest('button[aria-label="فتح لوحة تحكم الأدمن"]');
      if (!button || isAdminAuthenticated()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      validSession()
        .then((currentSession) => {
          if (currentSession) button.click();
          else signInAndOpen(button);
        })
        .catch(() => signInAndOpen(button));
    },
    true,
  );

  const uploaderObserver = new MutationObserver(attachVideoUploaders);
  if (document.documentElement) {
    uploaderObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
  }
  attachPdfUploadSync();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", showRecoveryDialog, { once: true });
  } else {
    showRecoveryDialog();
  }
  reportQrOpen();
  if (isAdminAuthenticated()) addLogoutButton();
  const ready = loadRemote();
  setInterval(() => {
    if (document.hidden) return;
    loadRemote();
    pollAdminEvents();
  }, 8000);

  window.aladhamSync = {
    ready,
    isAdminAuthenticated,
  };
/**
 * دالة استخراج رابط RSS وسحب فيديوهات قناة المدرس من يوتيوب
 * @param {string} channelUrlOrId - لينك القناة (channel/UC...) أو قائمة التشغيل (playlist?list=...) أو الـ Channel ID مباشرة
 * @param {object} meta - بيانات المادة والصف اللي الأدمن مختارها
 */
async function fetchTeacherYouTubeVideos(channelUrlOrId, meta = {}) {
  const {
    grade = "grade2",
    track = "all",
    subject = "",
    teacher = "",
    category = "lesson",     // "lesson" أو "motivational"
 isGeneral = false,
  filter = "",
  } = meta;

  const input = String(channelUrlOrId || "").trim();
  if (!input) throw new Error("من فضلك أدخل لينك قناة المدرس أو قائمة التشغيل");


const YT_API_KEY = "AIzaSyAMV3jpWtqWGEY5e1zroNZfjkg6N5tiszs";

  // 1. تحديد هل الرابط Playlist ولا Channel ID
  const playlistMatch = input.match(/[?&]list=([a-zA-Z0-9_-]+)/);
  const channelIdMatch = input.match(/channel\/(UC[a-zA-Z0-9_-]+)/);

  let targetPlaylistId = "";
  if (playlistMatch && playlistMatch[1]) {
    targetPlaylistId = playlistMatch[1];
  } else if (channelIdMatch && channelIdMatch[1]) {
    targetPlaylistId = "UU" + channelIdMatch[1].slice(2);
  } else if (/^UC[a-zA-Z0-9_-]+$/.test(input)) {
    targetPlaylistId = "UU" + input.slice(2);
  } else {
    throw new Error(
      "استخدم رابط قناة بصيغة youtube.com/channel/UC... أو رابط Playlist بصيغة youtube.com/playlist?list=..."
    );
  }

  // 2. جلب الفيديوهات مباشرةً من YouTube Data API v3 (بدون حد الـ 10 أو 15 فيديو)
  let items = [];
  let pageToken = "";
  do {
    const api = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&maxResults=50&playlistId=${targetPlaylistId}&key=${YT_API_KEY}${pageToken ? `&pageToken=${pageToken}` : ""}`;
    const res = await fetch(api);
    if (!res.ok) {
      throw new Error("فشل الاتصال بـ YouTube API، تأكد من الرابط أو تفعيل الـ API");
    }
    const data = await res.json();
    for (const entry of data.items || []) {
      const s = entry.snippet;
      const vid = s?.resourceId?.videoId;
      if (!vid || s.title === "Private video" || s.title === "Deleted video") continue;
      items.push({
        guid: `yt:video:${vid}`,
        title: s.title || "بدون عنوان",
        link: `https://www.youtube.com/watch?v=${vid}`,
        thumbnail: s.thumbnails?.high?.url || `https://img.youtube.com/vi/${vid}/hqdefault.jpg`,
        pubDate: s.publishedAt || new Date().toISOString(),
      });
    }
    pageToken = data.nextPageToken || "";
  } while (pageToken && items.length < 500);
// 3. تجهيز الفيديوهات بنفس شكل الدروس عندك في الموقع
  let rawFilter = String(filter || "").trim();

  const keywords = rawFilter
    .split(/[,،]/)
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);

  const filteredItems = keywords.length > 0
    ? items.filter((item) => {
        const title = String(item.title || "").toLowerCase();
        return keywords.some((k) => title.includes(k));
      })
    : items;
  return filteredItems.map((item) => {
    const idMatch = String(item.guid || item.link || "").match(/(?:yt:video:|v=)([a-zA-Z0-9_-]{11})/);
    const videoId = idMatch ? idMatch[1] : item.guid;

    return {
      id: `yt_${videoId}`,
      title: item.title || "بدون عنوان",
      url: item.link || `https://www.youtube.com/watch?v=${videoId}`,
      thumbnail: item.thumbnail || `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`,
      publishedAt: item.pubDate || new Date().toISOString(),
      grade,
      track,
      subject,
      teacher,
      category,
      isGeneral: isGeneral || category === "motivational" || grade === "all",
      enabled: true,
    };
  });
}

// إتاحة الدالة للموقع كله
window.fetchTeacherYouTubeVideos = fetchTeacherYouTubeVideos;
/**
 * حقن فورم سحب فيديوهات يوتيوب مباشرة جوه تاج الأدمن (من غير زرار عائم)
 */
function injectYouTubeFormInsideAdmin() {
  // لو الفورم موجود بالفعل جوه الصفحة، متكرروش
  if (document.getElementById("yt-admin-inline-card")) return;

  // بنلقط فورم إضافة الدرس جوه تاج الأدمن عن طريق خانة رابط الفيديو اللي عندك
  const adminVideoInput = document.querySelector('input[placeholder*="YouTube / Vimeo / Drive"]');
  if (!adminVideoInput) return; // لو تاج الأدمن مش مفتوح دلوقتي، اخرج

  // بنطلع للأب (الفورم أو الكارت اللي شايل خانات الأدمن) عشان نحط الفورم الجديد تحته مباشرةً
  const hostContainer = adminVideoInput.closest("form") || adminVideoInput.parentElement?.parentElement;
  if (!hostContainer) return;

  // إنشاء كارت الفورم المدمج بنفس ستايل الموقع
  const card = document.createElement("div");
  card.id = "yt-admin-inline-card";
  card.dir = "rtl";
  card.style.cssText = `
    margin-top: 16px;
    padding: 16px;
    border-radius: 16px;
    background: #0f172a;
    border: 1px solid #334155;
    color: #f8fafc;
    font-family: inherit;
  `;

  card.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;">
      <h4 style="margin:0;font-size:15px;font-weight:bold;color:#f8fafc;">📥 سحب فيديوهات من قناة المدرس / Playlist</h4>
      <span style="font-size:11px;color:#94a3b8;background:#1e293b;padding:3px 8px;border-radius:999px;">أدوات الأدمن</span>
    </div>

    <label style="display:block;font-size:12px;margin-bottom:4px;color:#cbd5e1;">رابط القناة (Channel UC...) أو قائمة التشغيل (Playlist)</label>
    <input id="yt-inline-url" type="url" dir="ltr" placeholder="https://www.youtube.com/playlist?list=..."
      style="width:100%;box-sizing:border-box;padding:10px;border-radius:10px;border:1px solid #334155;background:#1e293b;color:#fff;margin-bottom:10px;font-size:13px;" />

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:10px;">
      <div>
        <label style="display:block;font-size:12px;margin-bottom:4px;color:#cbd5e1;">الصف</label>
        <select id="yt-inline-grade" style="width:100%;padding:8px;border-radius:10px;border:1px solid #334155;background:#1e293b;color:#fff;font-size:13px;">
          <option value="all">كل الصفوف (عام)</option>
          <option value="grade1">الصف الأول الثانوي</option>
          <option value="grade2" selected>الصف الثاني الثانوي (بكالوريا)</option>
        </select>
      </div>
      <div>
        <label style="display:block;font-size:12px;margin-bottom:4px;color:#cbd5e1;">المسار</label>
        <select id="yt-inline-track" style="width:100%;padding:8px;border-radius:10px;border:1px solid #334155;background:#1e293b;color:#fff;font-size:13px;">
          <option value="all">كل المسارات</option>
          <option value="track_med">مسار الطب وعلوم الحياة</option>
          <option value="track_eng">مسار الهندسة وعلوم الحاسب</option>
          <option value="track_bus">مسار إدارة الأعمال</option>
          <option value="track_art">مسار الآداب والفنون</option>
        </select>
      </div>
    </div>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:10px;">
      <div>
        <label style="display:block;font-size:12px;margin-bottom:4px;color:#cbd5e1;">المادة</label>
        <input id="yt-inline-subject" type="text" placeholder="مثال: الفيزياء / العربي"
          style="width:100%;box-sizing:border-box;padding:8px;border-radius:10px;border:1px solid #334155;background:#1e293b;color:#fff;font-size:13px;" />
      </div>
      <div>
        <label style="display:block;font-size:12px;margin-bottom:4px;color:#cbd5e1;">اسم المدرس (اختياري)</label>
        <input id="yt-inline-teacher" type="text" placeholder="اسم المدرس"
          style="width:100%;box-sizing:border-box;padding:8px;border-radius:10px;border:1px solid #334155;background:#1e293b;color:#fff;font-size:13px;" />
      </div>
    </div>

    <div style="margin-bottom:12px;">
      <label style="display:block;font-size:12px;margin-bottom:4px;color:#cbd5e1;">نوع المحتوى</label>
      <select id="yt-inline-category" style="width:100%;padding:8px;border-radius:10px;border:1px solid #334155;background:#1e293b;color:#fff;font-size:13px;">
        <option value="lesson">درس / محاضرة</option>
        <option value="motivational">تحفيزي (يظهر لجميع الطلاب)</option>
        <option value="revision">مراجعة</option>
      </select>
    </div>
<label style="display:block;font-size:12px;margin:8px 0 4px;color:#cbd5e1;">فلتر المحتوى (اختياري - مثال: تانية ثانوي أو نحو)</label>
<input id="yt-inline-filter" type="text" placeholder="اتركه فارغاً لجلب الكل، أو اكتب كلمة من عنوان الفيديو" style="width:100%;box-sizing:border-box;padding:10px;border-radius:10px;border:1px solid #334155;background:#1e293b;color:#f8fafc;margin-bottom:10px;">
    <button id="yt-inline-fetch-btn" type="button"
      style="width:100%;padding:10px;border-radius:10px;border:none;background:#2563eb;color:#fff;font-weight:bold;cursor:pointer;font-size:14px;">
      جلب وحفظ الفيديوهات الآن
    </button>

    <div id="yt-inline-status" style="margin-top:10px;font-size:12px;color:#93c5fd;"></div>
    <div id="yt-inline-results" style="margin-top:10px;max-height:220px;overflow-y:auto;display:flex;flex-direction:column;gap:8px;"></div>
  `;

  // إضافة الكارت مباشرة بعد فورم الأدمن الحالي
  hostContainer.insertAdjacentElement("afterend", card);

  // ربط زرار الجلب بالدالة اللي عملناها
  card.querySelector("#yt-inline-fetch-btn").onclick = async () => {
    const status = card.querySelector("#yt-inline-status");
    const results = card.querySelector("#yt-inline-results");
    const url = card.querySelector("#yt-inline-url").value.trim();
    const grade = card.querySelector("#yt-inline-grade").value;
    const track = card.querySelector("#yt-inline-track").value;
    const subject = card.querySelector("#yt-inline-subject").value.trim();
    const teacher = card.querySelector("#yt-inline-teacher").value.trim();
    const category = card.querySelector("#yt-inline-category").value;
const filter = card.querySelector("#yt-inline-filter")?.value.trim() || "";

    status.style.color = "#93c5fd";
    status.textContent = "جاري سحب الفيديوهات من يوتيوب...";
    results.innerHTML = "";

    try {
      const videos = await window.fetchTeacherYouTubeVideos(url, {
        grade,
        track,
        subject,
        teacher,
        category,
        isGeneral: grade === "all" || category === "motivational",
        filter,
      });

   // الحفظ المباشر في قسم المدرسين (المربوط بـ Supabase وكل الأجهزة)
   const teachersKey = "aladham_teachers_v2";
   const existingTeachers = JSON.parse(localStorage.getItem(teachersKey) || "[]");
   const targetGrade = grade === "grade1" ? "grade1" : "grade2";

   const mergedMap = new Map(existingTeachers.map((item) => [item.videoUrl || item.id, item]));
   videos.forEach((v, idx) => {
     const videoUrl = v.url;
     mergedMap.set(videoUrl, {
       id: `tv-yt-${v.id || Date.now() + idx}`,
       grade: targetGrade,
       title: v.title,
       videoUrl: videoUrl,
       createdAt: Date.now() + idx,
       subjectName: subject || v.subject || "اللغة العربية",
       teacherName: teacher || v.teacher || "المدرس",
     });
   });
const finalTeachers = Array.from(mergedMap.values());
localStorage.setItem(teachersKey, JSON.stringify(finalTeachers));
await writeRows([{ storage_key: teachersKey, value: finalTeachers }]);
notifyApp(teachersKey);
 
      status.style.color = "#4ade80";
      status.textContent = `تم سحب وحفظ ${videos.length} فيديو بنجاح!`;

      results.innerHTML = videos
        .map(
          (v) => `
          <div style="display:flex;gap:8px;align-items:center;background:#1e293b;padding:8px;border-radius:10px;">
            <img src="${v.thumbnail}" alt="" style="width:64px;height:40px;object-fit:cover;border-radius:6px;" />
            <div style="flex:1;min-width:0;">
              <div style="font-size:12px;font-weight:bold;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${v.title}</div>
              <a href="${v.url}" target="_blank" rel="noopener" style="font-size:11px;color:#60a5fa;text-decoration:none;">فتح الفيديو ↗</a>
            </div>
          </div>
        `
        )
        .join("");
    } catch (err) {
      status.style.color = "#f87171";
      status.textContent = err?.message || "حدث خطأ أثناء السحب";
    }
  };
}

/**
 * دالة فلترة الدروس وفيديوهات اليوتيوب بكل الاختيارات
 */
function filterLessonsAndVideos(videos = [], filters = {}) {
  const {
    grade = "all",
    track = "all",
    category = "all",
    search = "",
    includeGeneral = true,
    showHidden = false,
    excludeIds = [],
  } = filters;

  const query = String(search).trim().toLowerCase();
  const excludedSet = new Set(excludeIds.map(String));

  return videos.filter((video) => {
    if (!video) return false;
    if (!showHidden && video.enabled === false) return false;
    if (excludedSet.has(String(video.id))) return false;

    const isGeneralVideo =
      video.isGeneral === true ||
      video.grade === "all" ||
      video.category === "motivational";

    if (grade !== "all" && !(includeGeneral && isGeneralVideo)) {
      if (video.grade && video.grade !== grade) return false;
    }

    if (track !== "all" && !(includeGeneral && isGeneralVideo)) {
      if (video.track && video.track !== "all" && video.track !== track) {
        return false;
      }
    }

    if (category !== "all" && video.category !== category) return false;

    if (query) {
      const title = String(video.title || "").toLowerCase();
      const teacher = String(video.teacher || "").toLowerCase();
      const url = String(video.url || "").toLowerCase();
      if (!title.includes(query) && !teacher.includes(query) && !url.includes(query)) {
        return false;
      }
    }

    return true;
  });
}

window.filterLessonsAndVideos = filterLessonsAndVideos;

// تشغيل المراقب بشكل مضمون حتى لو السكريبت اتحمل قبل الـ body
const adminFormObserver = new MutationObserver(() => injectYouTubeFormInsideAdmin());
if (document.documentElement) {
  adminFormObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
}
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", injectYouTubeFormInsideAdmin, { once: true });
} else {
  injectYouTubeFormInsideAdmin();
}
})();

// === نظام الكتب والتقييمات التفاعلية (كل فترة في صفحة واحدة + إجابات مقالية مرقّمة سؤال بسؤال) ===
(function initInteractivePdfBook() {
  const BOOK_KEY = "aladham_interactive_books_v1";
  const ANSWERS_KEY = "aladham_book_answers_v1";

  function loadPdfJs() {
    if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js";
      s.onload = () => {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc =
          "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
        resolve(window.pdfjsLib);
      };
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }

  function detectSubject(text, fileName) {
    const combined = `${text} ${fileName}`;
    if (/تاريخ|History/i.test(combined)) return "التاريخ الوطني";
    if (/عربي|لغة عربية|Arabic/i.test(combined)) return "اللغة العربية";
    if (/إنجليزي|انجليزي|English/i.test(combined)) return "اللغة الإنجليزية";
    if (/فلسفة|منطق/i.test(combined)) return "الفلسفة";
    if (/جغرافيا/i.test(combined)) return "الجغرافيا";
    return "تقييمات";
  }

  // تقسيم الـ PDF بحيث كل تقييم جواه 3 فترات منفصلة (periods: [ {title, pages}, ... ])
  async function parsePdfIntoGroupedAssessments(file, customCoverDataUrl, startPage = 4) {
    const pdfjsLib = await loadPdfJs();
    const arrayBuf = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: arrayBuf }).promise;

    let coverDataUrl = customCoverDataUrl;
    const p1 = await pdf.getPage(1);
    const p1Text = await p1.getTextContent();
    const firstPagesText = p1Text.items.map((it) => it.str).join(" ");

    if (!coverDataUrl) {
      const cvp = p1.getViewport({ scale: 0.6 });
      const cCanvas = document.createElement("canvas");
      cCanvas.width = cvp.width;
      cCanvas.height = cvp.height;
      await p1.render({ canvasContext: cCanvas.getContext("2d"), viewport: cvp }).promise;
      coverDataUrl = cCanvas.toDataURL("image/jpeg", 0.7);
    }

    const subject = detectSubject(firstPagesText, file.name);
    const periods = [];
    let currentPeriod = null;
    const maxPages = pdf.numPages;

    for (let p = startPage; p <= maxPages; p++) {
      const page = await pdf.getPage(p);
      const tc = await page.getTextContent();
      const text = tc.items.map((it) => it.str).join(" ");

      const vp = page.getViewport({ scale: 1.15 });
      const canvas = document.createElement("canvas");
      canvas.width = vp.width;
      canvas.height = vp.height;
      await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;
      const pageImg = canvas.toDataURL("image/jpeg", 0.7);

      const isNewPeriod = /(?:الفتر[ةه]|الفرت[ةه]|فتر[ةه]|فرت[ةه])/.test(text);
      if (isNewPeriod || !currentPeriod) {
        if (currentPeriod) periods.push(currentPeriod);
        let pTitle = `الفترة ${periods.length + 1}`;
        if (/الاول|الأول/.test(text)) pTitle = "الفترة الأولى";
        else if (/الثاني|الثانية/.test(text)) pTitle = "الفترة الثانية";
        else if (/الثالث|الثالثة/.test(text)) pTitle = "الفترة الثالثة";
        currentPeriod = {
          title: pTitle,
          pages: [{ pageNumber: p, image: pageImg }],
        };
      } else {
        currentPeriod.pages.push({ pageNumber: p, image: pageImg });
      }
    }
    if (currentPeriod) periods.push(currentPeriod);

    // تجميع كل 3 فترات في تقييم واحد مع الحفاظ على كل فترة منفصلة في تبويب لوحدها
    const assessments = [];
    const now = Date.now();
    for (let i = 0; i < periods.length; i += 3) {
      const group = periods.slice(i, i + 3);
      const evalNum = Math.floor(i / 3) + 1;
      assessments.push({
        id: `eval_${now}_${evalNum}`,
        subject,
        title: `${subject} - تقييم ${evalNum}`,
        subtitle: group.map((g) => g.title).join(" + "),
        cover: coverDataUrl,
        periods: group, // كل فترة منفصلة هنا!
        grade: "grade2",
        track: "all",
        enabled: true,
        createdAt: new Date().toISOString(),
      });
    }

    return assessments;
  }

  // فتح التقييم: كل فترة في صفحة لوحدها + أسئلة مقالية مرقّمة سؤال بسؤال
  function openInteractiveReader(assessment) {
    const existing = document.getElementById("aladham-reader-modal");
    if (existing) existing.remove();

    const periods = Array.isArray(assessment.periods) && assessment.periods.length
      ? assessment.periods
      : [{ title: "كل الصفحات", pages: assessment.pages || [] }];

    let activePeriodIdx = 0;
    const savedAll = JSON.parse(localStorage.getItem(ANSWERS_KEY) || "{}");
    const evalAnswers = savedAll[assessment.id] || {};

    const modal = document.createElement("div");
    modal.id = "aladham-reader-modal";
    modal.dir = "rtl";
    modal.style.cssText =
      "position:fixed;inset:0;z-index:99999;background:#020617;color:#f8fafc;display:flex;flex-direction:column;font-family:inherit;overflow:hidden;";

    modal.innerHTML = `
      <!-- الشريط العلوي مع تبويبات الفترات -->
      <div style="padding:12px 18px;background:#0f172a;border-bottom:1px solid #334155;display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px;">
        <strong style="color:#c084fc;font-size:16px;">📘 ${assessment.title}</strong>
        <div id="period-tabs" style="display:flex;gap:8px;flex-wrap:wrap;"></div>
        <button id="reader-close" style="padding:6px 14px;border-radius:8px;border:none;background:#dc2626;color:#fff;font-weight:bold;cursor:pointer;">إغلاق ✖</button>
      </div>

      <!-- المحتوى: كل صفحات الفترة في عمود + ورقة الإجابة المرقمة في عمود جنبها -->
      <div style="flex:1;display:flex;flex-wrap:wrap;overflow:auto;gap:18px;padding:18px;justify-content:center;align-items:flex-start;">
        <div id="period-pages-col" style="flex:2;min-width:300px;max-width:760px;display:flex;flex-direction:column;gap:14px;"></div>

        <div style="flex:1;min-width:280px;max-width:420px;background:#0f172a;border:1px solid #334155;border-radius:14px;padding:16px;position:sticky;top:0;max-height:85vh;overflow-y:auto;">
          <h4 id="ans-sheet-title" style="margin:0 0 12px;color:#38bdf8;font-size:15px;"></h4>

          <!-- الاختياري -->
          <div style="margin-bottom:14px;">
            <div style="font-size:13px;font-weight:bold;color:#e2e8f0;margin-bottom:8px;">أولاً: إجابة السؤال الأول (اختر):</div>
            <div id="mcq-list" style="display:flex;flex-direction:column;gap:8px;"></div>
          </div>

          <hr style="border:none;border-top:1px solid #334155;margin:14px 0;" />

          <!-- المقالي سؤال بسؤال -->
          <div>
            <div style="font-size:13px;font-weight:bold;color:#e2e8f0;margin-bottom:8px;">ثانياً: الأسئلة المقالية (سؤال بسؤال):</div>
            <div id="essay-list" style="display:flex;flex-direction:column;gap:10px;"></div>
            <button id="add-essay-btn" type="button" style="margin-top:10px;width:100%;padding:7px;border-radius:8px;border:1px dashed #64748b;background:#1e293b;color:#cbd5e1;font-size:12px;cursor:pointer;">+ إضافة سؤال مقالي آخر</button>
          </div>

          <button id="save-period-btn" type="button" style="margin-top:14px;width:100%;background:#16a34a;color:#fff;border:none;border-radius:8px;padding:10px;font-weight:bold;cursor:pointer;">💾 حفظ إجابات الفترة دي</button>
          <div id="save-period-msg" style="margin-top:6px;font-size:12px;color:#4ade80;text-align:center;"></div>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    function getPeriodState(pIdx) {
      if (!evalAnswers[pIdx]) {
        evalAnswers[pIdx] = {
          mcq: {},
          essays: { 2: "", 3: "", 4: "" }, // يبدأ من السؤال الثاني، الثالث، الرابع تلقائياً
          essayCount: 4,
        };
      }
      return evalAnswers[pIdx];
    }

    function saveAllAnswers() {
      savedAll[assessment.id] = evalAnswers;
      localStorage.setItem(ANSWERS_KEY, JSON.stringify(savedAll));
    }

    function renderPeriod() {
      const period = periods[activePeriodIdx];
      const state = getPeriodState(activePeriodIdx);

      // 1. أزرار الفترات فوق
      const tabsEl = document.getElementById("period-tabs");
      tabsEl.innerHTML = "";
      periods.forEach((p, idx) => {
        const active = idx === activePeriodIdx;
        const btn = document.createElement("button");
        btn.textContent = p.title;
        btn.style.cssText = `padding:6px 14px;border-radius:8px;border:1px solid ${active ? "#c084fc" : "#475569"};background:${active ? "#7c3aed" : "#1e293b"};color:#fff;font-size:13px;font-weight:bold;cursor:pointer;`;
        btn.onclick = () => {
          activePeriodIdx = idx;
          renderPeriod();
        };
        tabsEl.appendChild(btn);
      });

      // 2. كل صفحات الفترة الواحدة تحت بعض
      const pagesCol = document.getElementById("period-pages-col");
      pagesCol.innerHTML = "";
      (period.pages || []).forEach((pg, i) => {
        const wrap = document.createElement("div");
        wrap.style.cssText = "background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 8px 24px rgba(0,0,0,0.4);";
        wrap.innerHTML = `
          <div style="background:#1e293b;color:#cbd5e1;padding:6px 12px;font-size:12px;text-align:right;">${period.title} — صفحة ${i + 1} (من الكتاب ص ${pg.pageNumber})</div>
          <img src="${pg.image}" style="width:100%;display:block;" alt="صفحة ${pg.pageNumber}" />
        `;
        pagesCol.appendChild(wrap);
      });

      // 3. عنوان ورقة الإجابة
      document.getElementById("ans-sheet-title").textContent = `✍️ ورقة إجابة: ${period.title}`;

      // 4. الاختياري
      const mcqList = document.getElementById("mcq-list");
      mcqList.innerHTML = "";
      [1, 2].forEach((qNum) => {
        const row = document.createElement("div");
        row.style.cssText = "display:flex;align-items:center;justify-content:space-between;background:#1e293b;padding:8px 10px;border-radius:8px;";
        const opts = ["أ", "ب", "ج", "د"]
          .map((opt) => {
            const active = state.mcq[qNum] === opt;
            return `<button type="button" data-q="${qNum}" data-opt="${opt}" style="width:32px;height:32px;border-radius:6px;border:1px solid ${active ? "#a855f7" : "#475569"};background:${active ? "#7c3aed" : "#0f172a"};color:#fff;font-weight:bold;cursor:pointer;">${opt}</button>`;
          })
          .join("");
        row.innerHTML = `<span style="font-size:13px;">نقطة ${qNum}:</span><div style="display:flex;gap:6px;">${opts}</div>`;
        mcqList.appendChild(row);
      });
      mcqList.querySelectorAll("button").forEach((btn) => {
        btn.onclick = () => {
          state.mcq[btn.getAttribute("data-q")] = btn.getAttribute("data-opt");
          saveAllAnswers();
          renderPeriod();
        };
      });

      // 5. المقالي مرقّم سؤال بسؤال (السؤال الثاني، الثالث، الرابع...)
      const essayList = document.getElementById("essay-list");
      essayList.innerHTML = "";
      const arabicNames = {
        2: "السؤال الثاني",
        3: "السؤال الثالث",
        4: "السؤال الرابع",
        5: "السؤال الخامس",
        6: "السؤال السادس",
        7: "السؤال السابع",
        8: "السؤال الثامن",
      };
      for (let q = 2; q <= state.essayCount; q++) {
        const qLabel = arabicNames[q] || `السؤال ${q}`;
        const box = document.createElement("div");
        box.style.cssText = "background:#1e293b;padding:10px;border-radius:10px;";
        box.innerHTML = `
          <label style="display:block;font-size:13px;font-weight:bold;color:#c084fc;margin-bottom:6px;">إجابة ${qLabel} (مقالي):</label>
          <textarea data-eq="${q}" rows="3" placeholder="اكتب إجابة ${qLabel} هنا..." style="width:100%;box-sizing:border-box;padding:8px;border-radius:8px;border:1px solid #475569;background:#0f172a;color:#fff;font-size:13px;resize:vertical;">${state.essays[q] || ""}</textarea>
        `;
        essayList.appendChild(box);
      }

      essayList.querySelectorAll("textarea").forEach((ta) => {
        ta.addEventListener("input", (e) => {
          state.essays[ta.getAttribute("data-eq")] = e.target.value;
          saveAllAnswers();
        });
      });

      document.getElementById("save-period-msg").textContent = "";
    }

    document.getElementById("add-essay-btn").onclick = () => {
      const state = getPeriodState(activePeriodIdx);
      state.essayCount++;
      state.essays[state.essayCount] = "";
      renderPeriod();
    };

    document.getElementById("save-period-btn").onclick = () => {
      saveAllAnswers();
      document.getElementById("save-period-msg").textContent = `✅ تم حفظ إجابات ${periods[activePeriodIdx].title} بنجاح!`;
    };

    document.getElementById("reader-close").onclick = () => modal.remove();

    renderPeriod();
  }

  function injectUI() {
    const isAdmin = Boolean(window.aladhamSync?.isAdminAuthenticated?.());
     // ندور أولاً على لوحة تحكم التقييمات التانية عشان نحطها جنبها بالظبط
    const evalControls = Array.from(document.querySelectorAll("div, section, form")).find((el) =>
      /(تحكم.*تقييمات|إدارة التقييمات|إضافة تقييم)/.test(el.textContent || "") &&
      el.textContent.length < 400
    );
    const adminAnchor = evalControls || document.getElementById("yt-admin-inline-card");

    if (isAdmin && adminAnchor && !document.getElementById("aladham-book-admin")) {
    
    const box = document.createElement("div");
      box.id = "aladham-book-admin";
      box.dir = "rtl";
      box.style.cssText =
        "margin:16px auto;max-width:960px;padding:16px;border:1px solid #38bdf8;border-radius:14px;background:#0f172a;color:#f8fafc;";
      box.innerHTML = `
        <h4 style="margin:0 0 10px;color:#38bdf8;">📘 مولد التقييمات التفاعلية من PDF (كل فترة في صفحة + مقالي مرقّم)</h4>
        <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;">
          <label style="font-size:12px;">ملف PDF: <input id="bk-pdf-file" type="file" accept="application/pdf" style="font-size:12px;" /></label>
          <label style="font-size:12px;">غلاف (اختياري): <input id="bk-cover-file" type="file" accept="image/*" style="font-size:12px;" /></label>
          <label style="font-size:12px;">ابدأ من صفحة: <input id="bk-start" type="number" value="4" min="1" style="width:65px;padding:5px;border-radius:6px;border:1px solid #475569;background:#1e293b;color:#fff;font-size:12px;" /></label>
          <button id="bk-upload-btn" style="background:#0284c7;color:#fff;border:none;border-radius:8px;padding:7px 14px;font-weight:bold;cursor:pointer;">تقسيم وإنشاء التقييمات</button>
        </div>
        <div id="bk-status" style="margin-top:8px;font-size:12px;color:#94a3b8;"></div>
      `;
      adminAnchor.insertAdjacentElement("afterend", box);

      document.getElementById("bk-upload-btn").addEventListener("click", async () => {
        const file = document.getElementById("bk-pdf-file").files?.[0];
        const coverFile = document.getElementById("bk-cover-file").files?.[0];
        const startPage = Math.max(1, parseInt(document.getElementById("bk-start").value || "4", 10));
        const status = document.getElementById("bk-status");
        if (!file) { status.textContent = "⚠️ اختار ملف PDF الأول."; return; }

        status.textContent = "⏳ جاري فصل كل فترة في صفحة لوحدها وتجميع التقييمات...";
        try {
          let customCover = null;
          if (coverFile) {
            customCover = await new Promise((res) => {
              const r = new FileReader();
              r.onload = () => res(r.result);
              r.readAsDataURL(coverFile);
            });
          }

          const newAssessments = await parsePdfIntoGroupedAssessments(file, customCover, startPage);
          const all = JSON.parse(localStorage.getItem(BOOK_KEY) || "[]");
          localStorage.setItem(BOOK_KEY, JSON.stringify([...newAssessments, ...all]));
          status.textContent = `✅ تم إنشاء ${newAssessments.length} تقييم تفاعلي (كل فترة في صفحة مستقلة)!`;
          renderBooksShelf();
        } catch (err) {
          status.textContent = "❌ حصل خطأ: " + (err.message || err);
        }
      });
    }

    renderBooksShelf();
  }


  function renderBooksShelf() {
    const items = JSON.parse(localStorage.getItem(BOOK_KEY) || "[]");
    let shelf = document.getElementById("aladham-books-shelf");

    // يظهر فقط لما نكون في صفحة الاختبارات / التقييمات
    const isTestsPage = /التقييمات والاختبارات/.test(document.body.innerText || "");
    if (items.length === 0 || !isTestsPage) {
      if (shelf) shelf.remove();
      return;
    }

    if (!shelf) {
      shelf = document.createElement("div");
      shelf.id = "aladham-books-shelf";
      shelf.dir = "rtl";
      shelf.style.cssText =
        "margin:16px auto;max-width:1050px;padding:16px;display:flex;flex-wrap:wrap;gap:14px;justify-content:center;";

      const headings = Array.from(document.querySelectorAll("h1,h2,h3,h4,div"));
      const evalSection = headings.find(
        (el) => /التقييمات والاختبارات/.test(el.textContent || "") && el.textContent.length < 60
      );
      if (evalSection && evalSection.parentElement) {
        evalSection.parentElement.insertBefore(shelf, evalSection.nextSibling);
      }
    }

    shelf.innerHTML = "";
    items.forEach((item) => {
      const pCount = item.periods?.length || 1;
      const card = document.createElement("div");
      card.style.cssText =
        "width:190px;background:#0f172a;border:1px solid #334155;border-radius:12px;overflow:hidden;cursor:pointer;box-shadow:0 6px 18px rgba(0,0,0,0.3);";
      card.innerHTML = `
        <img src="${item.cover}" style="width:100%;height:220px;object-fit:cover;display:block;" alt="${item.title}" />
        <div style="padding:10px;text-align:center;">
          <div style="font-weight:bold;color:#f8fafc;font-size:13px;">${item.title}</div>
          <div style="font-size:11px;color:#c084fc;margin:3px 0;">${item.subtitle || ""}</div>
          <div style="font-size:11px;color:#38bdf8;">${pCount} فترات منفصلة • اضغط للحل</div>
        </div>
      `;
      card.addEventListener("click", () => openInteractiveReader(item));
      shelf.appendChild(card);
    });
  }
  setInterval(injectUI, 2500);
})();
// === إضافة أداة عرض ومسح سجل الإشعارات (مربوطة تلقائياً بـ Supabase) ===
(function initNotificationsHistoryTool() {
  const NOTIF_KEY = "aladham_notifications_v2";

  function readNotifications() {
    try {
      const list = JSON.parse(localStorage.getItem(NOTIF_KEY) || "[]");
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  function formatNotifDate(n) {
    const raw = n?.ts || n?.createdAt || n?.date;
    if (!raw) return "";
    const d = new Date(Number(raw) || raw);
    return isNaN(d.getTime()) ? String(raw) : d.toLocaleString("ar-EG");
  }

  function renderHistory() {
    const listEl = document.getElementById("aladham-notif-history-list");
    if (!listEl) return;

    const items = readNotifications();
    if (items.length === 0) {
      listEl.innerHTML = `<p style="margin:0;font-size:13px;color:#94a3b8;">مفيش إشعارات محفوظة حالياً.</p>`;
      return;
    }

    listEl.innerHTML = items
      .map((n, idx) => {
        const id = String(n?.id ?? idx);
        const title = String(n?.title || n?.heading || "إشعار بدون عنوان");
        const body = String(n?.body || n?.message || n?.text || "");
        const dateStr = formatNotifDate(n);
        const badge = n?.type === "global"
          ? `<span style="font-size:10px;background:#1d4ed8;color:#fff;padding:2px 6px;border-radius:999px;">عام (لكل الطلبة)</span>`
          : `<span style="font-size:10px;background:#475569;color:#fff;padding:2px 6px;border-radius:999px;">محلي</span>`;

        return `
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;padding:10px 12px;background:#1e293b;border:1px solid #334155;border-radius:10px;">
            <div style="flex:1;min-width:0;">
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:4px;">
                <strong style="font-size:13px;color:#f8fafc;">${title}</strong>
                ${badge}
              </div>
              ${body ? `<div style="font-size:12px;color:#cbd5e1;line-height:1.6;">${body}</div>` : ""}
              ${dateStr ? `<div style="font-size:11px;color:#64748b;margin-top:4px;">${dateStr}</div>` : ""}
            </div>
            <button type="button" data-del-notif="${id}" style="background:#dc2626;color:#fff;border:none;border-radius:8px;padding:6px 10px;font-size:12px;font-weight:bold;cursor:pointer;white-space:nowrap;">
              مسح
            </button>
          </div>
        `;
      })
      .join("");

    // ربط أزرار المسح الفردي
    listEl.querySelectorAll("button[data-del-notif]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const targetId = btn.getAttribute("data-del-notif");
        if (!confirm("متأكد إنك عاوز تمسح الإشعار ده؟ (لو عام هيتمسح من عند الطلبة كلهم)")) return;
        const next = readNotifications().filter((n, idx) => String(n?.id ?? idx) !== targetId);
        // الحفظ في localStorage يطلق المزامنة التلقائية مع Supabase فوراً
        localStorage.setItem(NOTIF_KEY, JSON.stringify(next));
        renderHistory();
      });
    });
  }

  function injectHistoryUI() {
    if (document.getElementById("aladham-notif-history-box")) {
      return;
    }
    // نظهر الأداة فقط لو الأدمن مسجّل دخول
    if (!window.aladhamSync?.isAdminAuthenticated?.()) return;

    // نضعها تحت أداة PDF أو تحت كارت اليوتيوب جوه لوحة الأدمن
    const anchor =
      document.getElementById("pdfEvalBox") ||
      document.getElementById("yt-admin-inline-card");
    if (!anchor) return;

    const box = document.createElement("div");
    box.id = "aladham-notif-history-box";
    box.dir = "rtl";
    box.style.cssText =
      "margin-top:16px;padding:16px;border:1px solid #f59e0b;border-radius:14px;background:#0f172a;color:#f8fafc;font-family:inherit;";
    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:12px;">
        <h4 style="margin:0;font-size:15px;font-weight:bold;color:#fbbf24;">🔔 سجل الإشعارات المرسلة (Supabase)</h4>
        <div style="display:flex;gap:6px;">
          <button type="button" id="aladham-notif-refresh-btn" style="background:#334155;color:#fff;border:none;border-radius:8px;padding:5px 10px;font-size:12px;cursor:pointer;">تحديث</button>
          <button type="button" id="aladham-notif-clear-all-btn" style="background:#991b1b;color:#fff;border:none;border-radius:8px;padding:5px 10px;font-size:12px;cursor:pointer;">مسح الكل</button>
        </div>
      </div>
      <div id="aladham-notif-history-list" style="display:flex;flex-direction:column;gap:8px;max-height:280px;overflow-y:auto;"></div>
    `;

    anchor.insertAdjacentElement("afterend", box);

    document.getElementById("aladham-notif-refresh-btn")?.addEventListener("click", renderHistory);
    document.getElementById("aladham-notif-clear-all-btn")?.addEventListener("click", () => {
      if (!confirm("متأكد إنك عاوز تمسح كل الإشعارات من السجل و Supabase؟")) return;
      localStorage.setItem(NOTIF_KEY, JSON.stringify([]));
      renderHistory();
    });

    renderHistory();
  }

  // تحديث تلقائي عند أي تغيير في الإشعارات
  window.addEventListener("storage", (e) => {
    if (e.key === NOTIF_KEY) renderHistory();
  });

  setInterval(injectHistoryUI, 1500);
})();
// === تتبّع وعرض سجل الطالب (المحاضرات + الامتحانات) في لوحة الأدمن ===
(function initStudentActivityTracker() {
  const STUDENTS_KEY = "aladham_students_v2";
  const ACTIVITY_KEY = "aladham_student_activity_v1";

  function readJson(key, fallback) {
    try {
      const val = JSON.parse(localStorage.getItem(key) || "");
      return val ?? fallback;
    } catch {
      return fallback;
    }
  }

  // دالة عامة تناديها لما الطالب يشوف محاضرة
  window.trackStudentLesson = function (studentEmail, lessonTitle) {
    if (!studentEmail || !lessonTitle) return;
    const key = String(studentEmail).toLowerCase();
    const all = readJson(ACTIVITY_KEY, {});
    all[key] ||= { lessons: [], exams: [] };
    if (!all[key].lessons.some((l) => l.title === lessonTitle)) {
      all[key].lessons.unshift({
        title: lessonTitle,
        date: new Date().toLocaleString("ar-EG"),
      });
      localStorage.setItem(ACTIVITY_KEY, JSON.stringify(all));
    }
  };

  // دالة عامة تناديها لما الطالب يدخل/يخلص امتحان
  window.trackStudentExam = function (studentEmail, examTitle, score = "") {
    if (!studentEmail || !examTitle) return;
    const key = String(studentEmail).toLowerCase();
    const all = readJson(ACTIVITY_KEY, {});
    all[key] ||= { lessons: [], exams: [] };
    all[key].exams.unshift({
      title: examTitle,
      score: score !== "" ? String(score) : "تم الدخول",
      date: new Date().toLocaleString("ar-EG"),
    });
    localStorage.setItem(ACTIVITY_KEY, JSON.stringify(all));
  };

  function renderStudentsList() {
    const listEl = document.getElementById("aladham-students-list");
    if (!listEl) return;

    const students = readJson(STUDENTS_KEY, {});
    const activity = readJson(ACTIVITY_KEY, {});
    const entries = Object.entries(students);

    if (entries.length === 0) {
      listEl.innerHTML = `<p style="margin:0;font-size:13px;color:#94a3b8;">مفيش طلاب مسجلين حالياً على هذا الجهاز.</p>`;
      return;
    }

    listEl.innerHTML = entries
      .map(([key, st]) => {
        const email = String(st?.email || key).toLowerCase();
        const name = String(st?.name || "طالب بدون اسم");
        const grade = String(st?.grade || "—");
        const act = activity[email] || { lessons: [], exams: [] };

        const lessonsHtml = act.lessons.length
          ? act.lessons
              .slice(0, 5)
              .map((l) => `<li>🎬 ${l.title} <span style="opacity:.6">(${l.date})</span></li>`)
              .join("")
          : `<li style="opacity:.6">لم يشاهد محاضرات بعد</li>`;

        const examsHtml = act.exams.length
          ? act.exams
              .slice(0, 5)
              .map((ex) => `<li>📝 ${ex.title} — <strong>${ex.score}</strong> <span style="opacity:.6">(${ex.date})</span></li>`)
              .join("")
          : `<li style="opacity:.6">لم يدخل امتحانات بعد</li>`;

        return `
          <div style="padding:12px;background:#1e293b;border:1px solid #334155;border-radius:10px;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
              <div>
                <div style="font-size:14px;font-weight:bold;color:#f8fafc;">${name} <span style="font-size:11px;color:#94a3b8;">(${grade})</span></div>
                <div style="font-size:12px;color:#cbd5e1;direction:ltr;text-align:right;">${email}</div>
              </div>
              <button type="button" data-del-student="${key}" style="background:#dc2626;color:#fff;border:none;border-radius:8px;padding:6px 10px;font-size:12px;font-weight:bold;cursor:pointer;">
                مسح
              </button>
            </div>
            <div style="margin-top:10px;padding-top:8px;border-top:1px solid #334155;font-size:12px;color:#e2e8f0;">
              <div style="color:#38bdf8;font-weight:bold;margin-bottom:4px;">المحاضرات المشاهَدة (${act.lessons.length}):</div>
              <ul style="margin:0 0 8px;padding-right:18px;line-height:1.7;">${lessonsHtml}</ul>
              <div style="color:#fbbf24;font-weight:bold;margin-bottom:4px;">الامتحانات (${act.exams.length}):</div>
              <ul style="margin:0;padding-right:18px;line-height:1.7;">${examsHtml}</ul>
            </div>
          </div>
        `;
      })
      .join("");

    listEl.querySelectorAll("button[data-del-student]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const targetKey = btn.getAttribute("data-del-student");
        if (!confirm(`متأكد إنك عاوز تمسح الطالب (${targetKey})؟`)) return;
        const current = readJson(STUDENTS_KEY, {});
        delete current[targetKey];
        localStorage.setItem(STUDENTS_KEY, JSON.stringify(current));
        renderStudentsList();
      });
    });
  }

  function injectStudentsUI() {
    if (document.getElementById("aladham-students-manager-box")) return;
    if (!window.aladhamSync?.isAdminAuthenticated?.()) return;

    const anchor =
      document.getElementById("aladham-notif-history-box") ||
      document.getElementById("pdfEvalBox") ||
      document.getElementById("yt-admin-inline-card");
    if (!anchor) return;

    const box = document.createElement("div");
    box.id = "aladham-students-manager-box";
    box.dir = "rtl";
    box.style.cssText =
      "margin-top:16px;padding:16px;border:1px solid #38bdf8;border-radius:14px;background:#0f172a;color:#f8fafc;font-family:inherit;";
    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:12px;">
        <h4 style="margin:0;font-size:15px;font-weight:bold;color:#38bdf8;">👥 إدارة الطلاب وسجل النشاط</h4>
        <button type="button" id="aladham-students-refresh-btn" style="background:#334155;color:#fff;border:none;border-radius:8px;padding:5px 10px;font-size:12px;cursor:pointer;">تحديث</button>
      </div>
      <div id="aladham-students-list" style="display:flex;flex-direction:column;gap:10px;max-height:360px;overflow-y:auto;"></div>
    `;

    anchor.insertAdjacentElement("afterend", box);
    document.getElementById("aladham-students-refresh-btn")?.addEventListener("click", renderStudentsList);
    renderStudentsList();
  }

  window.addEventListener("storage", (e) => {
    if (e.key === STUDENTS_KEY || e.key === ACTIVITY_KEY) renderStudentsList();
  });

  setInterval(injectStudentsUI, 1500);
})();
// === فتح وتحميل الكتب مباشرةً من Supabase للطلاب (حتى أول مرة بدون IndexedDB) ===
(function initDirectPdfLinks() {
  const BOOKS_KEY = "aladham_books_v2";
  const URLS_KEY = "aladham_pdf_urls_v1";

  function readJson(key, fallback) {
    try {
      return JSON.parse(localStorage.getItem(key) || "") ?? fallback;
    } catch {
      return fallback;
    }
  }

  function getBookUrl(book, urlsCache) {
    if (!book) return "";
    if (book.pdfUrl) return book.pdfUrl;
    const id = String(book.pdfBlobId || book.id || "");
    return id && urlsCache[id] ? urlsCache[id] : "";
  }

  function injectDirectPdfBar() {
    if (document.getElementById("aladham-direct-pdfs-box")) return;

    const books = readJson(BOOKS_KEY, []);
    const urlsCache = readJson(URLS_KEY, {});
    const readyBooks = (Array.isArray(books) ? books : [])
      .map((b) => ({ ...b, directUrl: getBookUrl(b, urlsCache) }))
      .filter((b) => b.directUrl);

    if (readyBooks.length === 0) return;

    // بنحاول نحط القسم جوه صفحة الكتب أو في مكان واضح للمستخدم
    const host =
      document.querySelector('[data-section="books"]') ||
      document.querySelector("main") ||
      document.body;
    if (!host) return;

    const box = document.createElement("div");
    box.id = "aladham-direct-pdfs-box";
    box.dir = "rtl";
    box.style.cssText =
      "margin:16px auto;max-width:960px;padding:16px;border:1px solid #38bdf8;border-radius:14px;background:#0f172a;color:#f8fafc;font-family:inherit;";
    box.innerHTML = `
      <h4 style="margin:0 0 12px;font-size:15px;font-weight:bold;color:#38bdf8;">📚 الكتب المتاحة للمعاينة والتحميل المباشر</h4>
      <div style="display:flex;flex-direction:column;gap:8px;">
        ${readyBooks
          .map(
            (b) => `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 12px;background:#1e293b;border:1px solid #334155;border-radius:10px;">
            <div style="font-size:13px;font-weight:bold;">${String(b.title || b.name || "كتاب PDF")}</div>
            <div style="display:flex;gap:8px;">
              <a href="${b.directUrl}" target="_blank" rel="noopener" style="background:#2563eb;color:#fff;text-decoration:none;border-radius:8px;padding:6px 12px;font-size:12px;font-weight:bold;">معاينة</a>
              <a href="${b.directUrl}" download target="_blank" rel="noopener" style="background:#16a34a;color:#fff;text-decoration:none;border-radius:8px;padding:6px 12px;font-size:12px;font-weight:bold;">تحميل PDF</a>
            </div>
          </div>
        `
          )
          .join("")}
      </div>
    `;

    host.appendChild(box);
  }

  window.addEventListener("storage", (e) => {
    if (e.key === BOOKS_KEY || e.key === URLS_KEY) {
      document.getElementById("aladham-direct-pdfs-box")?.remove();
      injectDirectPdfBar();
    }
  });

  setInterval(injectDirectPdfBar, 2000);
})();
// === منع رجوع سجل الغش الممسوح بعد Refresh ===
(function initCheatClearGuard() {
  const CHEAT_KEY = "aladham_cheating_v2";
  const CLEAR_TS_KEY = "aladham_cheating_cleared_at_v1";

  function filterOldCheats() {
    const clearedAt = Number(localStorage.getItem(CLEAR_TS_KEY) || "0");
    if (!clearedAt) return;
    try {
      const list = JSON.parse(localStorage.getItem(CHEAT_KEY) || "[]");
      if (!Array.isArray(list)) return;
      const fresh = list.filter((item) => {
        const t = new Date(item.created_at || item.time || item.timestamp || 0).getTime();
        return !t || t > clearedAt;
      });
      if (fresh.length !== list.length) {
        localStorage.setItem(CHEAT_KEY, JSON.stringify(fresh));
      }
    } catch {}
  }

  // لما تدوس أي زرار فيه "مسح السجل" أو "حذف الكل" نسجل وقت المسح
  document.addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    const txt = (btn.innerText || "").trim();
    if (txt.includes("مسح السجل") || txt.includes("مسح سجل الغش") || txt.includes("حذف السجل")) {
      localStorage.setItem(CLEAR_TS_KEY, String(Date.now()));
    }
  });

  // نشغّله أول ما الصفحة تحمل وكل ثانية احتياطي
  filterOldCheats();
  setInterval(filterOldCheats, 1500);
})();
// === إضافة مربع كتابة إجابة للأسئلة المقالي فقط (مع بقاء الاختياري كما هو) ===
(function initEssayAnswerBoxes() {
  const ESSAY_STORAGE_KEY = "aladham_essay_answers_v1";
  const ESSAY_REGEX =
    /مقالي|اكتب\s*مقال|تحدث\s*عن|ناقش|اشرح|علل|بم\s*تفسر|ما\s*النتائج|دلل\s*على|ما\s*رأيك|أيد|قارن|وضح|فسر|استنتج|تاريخيا|تاريخياً|أثبت|لماذا|كيف|ما\s*العلاقة|حدد\s*أثر|اذكر\s*سبب/;

  function readAnswers() {
    try {
      return JSON.parse(localStorage.getItem(ESSAY_STORAGE_KEY) || "{}");
    } catch {
      return {};
    }
  }

  function saveAnswer(qKey, text) {
    const all = readAnswers();
    all[qKey] = text;
    localStorage.setItem(ESSAY_STORAGE_KEY, JSON.stringify(all));
  }

  function injectEssayBoxes() {
    const candidates = document.querySelectorAll("div, section, li, article");
    const saved = readAnswers();

    candidates.forEach((el, idx) => {
      if (el.dataset.essayInjected) return;
      if (el.querySelector("textarea, .aladham-essay-box")) return;
      if (el.children.length > 8) return;

      // تجاهل السؤال لو كان اختياري (فيه radio buttons أو اختيارات أ/ب)
      if (el.querySelector('input[type="radio"]')) return;
      const text = (el.innerText || "").trim();
      if (text.length < 10 || text.length > 500) return;
      if (/(?:^|\s)[أاإ]\s*[-.)]/.test(text) && /(?:^|\s)ب\s*[-.)]/.test(text)) return;

      // التأكد إن السؤال مقالي
      if (!ESSAY_REGEX.test(text)) return;

      // نحقن المربع في أصغر عنصر يحتوي السؤال مش الأب الكبير
      const hasMatchingChild = Array.from(el.children).some((ch) =>
        ESSAY_REGEX.test(ch.innerText || "")
      );
      if (hasMatchingChild) return;

      el.dataset.essayInjected = "true";
      const qKey = "q_" + text.slice(0, 60).replace(/\s+/g, "_") + "_" + idx;

      const box = document.createElement("div");
      box.className = "aladham-essay-box";
      box.dir = "rtl";
      box.style.cssText =
        "margin-top:10px;padding:12px;border:1px solid #475569;border-radius:10px;background:#0f172a;";

      box.innerHTML = `
        <label style="display:block;font-size:12px;color:#93c5fd;margin-bottom:6px;font-weight:bold;">
          ✍️ اكتب إجابتك / المقال هنا:
        </label>
        <textarea rows="5" placeholder="ابدأ الكتابة هنا..." style="width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #334155;background:#1e293b;color:#f8fafc;font-family:inherit;font-size:13px;line-height:1.7;resize:vertical;"></textarea>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-top:8px;">
          <span class="essay-words" style="font-size:11px;color:#94a3b8;">0 كلمة</span>
          <button type="button" class="essay-save-btn" style="background:#16a34a;color:#fff;border:none;border-radius:6px;padding:5px 12px;font-size:12px;font-weight:bold;cursor:pointer;">حفظ الإجابة</button>
        </div>
      `;

      const textarea = box.querySelector("textarea");
      const counter = box.querySelector(".essay-words");
      const saveBtn = box.querySelector(".essay-save-btn");

      if (saved[qKey]) {
        textarea.value = saved[qKey];
        const w = saved[qKey].trim() ? saved[qKey].trim().split(/\s+/).length : 0;
        counter.textContent = `${w} كلمة`;
      }

      textarea.addEventListener("input", () => {
        const val = textarea.value;
        const w = val.trim() ? val.trim().split(/\s+/).length : 0;
        counter.textContent = `${w} كلمة`;
        saveAnswer(qKey, val);
      });

      saveBtn.addEventListener("click", () => {
        saveAnswer(qKey, textarea.value);
        saveBtn.textContent = "تم الحفظ ✓";
        setTimeout(() => (saveBtn.textContent = "حفظ الإجابة"), 1500);
      });

      el.appendChild(box);
    });
  }

  setInterval(injectEssayBoxes, 1500);
})();
