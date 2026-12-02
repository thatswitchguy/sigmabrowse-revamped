const express = require("express");
const http = require("http");
const { execFileSync } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");
const { WebSocketServer } = require("ws");

const APP_NAME = "EclipseX revamped";
const PORT = Number(process.env.PORT || 3000);

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 1024 * 1024,
  perMessageDeflate: false
});

// One shared Chromium process.
let browser = null;
let browserPromise = null;
let chromiumStatus = "starting";

app.disable("x-powered-by");
app.use(express.json({ limit: "10kb" }));

function findChromium() {
  if (process.env.CHROMIUM_PATH) {
    return process.env.CHROMIUM_PATH;
  }

  for (const name of ["chromium", "chromium-browser", "google-chrome"]) {
    try {
      const found = execFileSync("which", [name], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      }).trim();

      if (found) return found;
    } catch {}
  }

  return undefined;
}

async function launchChromium() {
  chromiumStatus = "starting";
  console.log(`[${APP_NAME}] Launching Chromium...`);

  try {
    const executablePath = findChromium();

    const launched = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      timeout: 60000,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--disable-background-networking",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-features=Translate,BackForwardCache",
        "--no-first-run",
        "--no-default-browser-check"
      ]
    });

    browser = launched;
    chromiumStatus = "ready";

    launched.on("disconnected", () => {
      console.error(`[${APP_NAME}] Chromium disconnected.`);

      if (browser === launched) {
        browser = null;
      }

      browserPromise = null;
      chromiumStatus = "stopped";
    });

    console.log(`[${APP_NAME}] Chromium is ready.`);
    return launched;

  } catch (error) {
    browser = null;
    browserPromise = null;
    chromiumStatus = "failed";

    console.error(
      `[${APP_NAME}] Chromium launch failed:`,
      error.message
    );

    throw error;
  }
}

function getBrowser() {
  if (browser && browser.isConnected()) {
    return Promise.resolve(browser);
  }

  if (!browserPromise) {
    browserPromise = launchChromium();
  }

  return browserPromise;
}

// Start Chromium in the background.
getBrowser().catch(() => {});

// Health check.
app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    app: APP_NAME,
    chromium: Boolean(browser && browser.isConnected()),
    chromiumStatus
  });
});

// Compatibility with the old frontend login requests.
// Authentication is disabled.
app.post("/api/login", (_req, res) => {
  res.json({ ok: true });
});

app.post("/api/logout", (_req, res) => {
  res.json({ ok: true });
});

app.use("/api", (_req, res) => {
  res.status(404).json({
    error: "Unknown API endpoint."
  });
});

// Serve frontend.
app.use(express.static(path.join(__dirname, "public"), {
  index: "index.html",
  etag: true,
  maxAge: process.env.NODE_ENV === "production" ? "1h" : 0
}));

// Website URL validation.
function safeWebUrl(input) {
  const text = String(input || "").trim();

  if (!text) {
    throw new Error("Enter a website or search term.");
  }

  let url;

  try {
    url = new URL(text);
  } catch {
    if (/^(www\.)?[^\s.]+(\.[^\s.]+)+(\/.*)?$/i.test(text)) {
      url = new URL(`https://${text}`);
    } else {
      url = new URL(
        `https://www.google.com/search?q=${encodeURIComponent(text)}`
      );
    }
  }

  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Only HTTP and HTTPS websites are supported.");
  }

  const host = url.hostname.toLowerCase();

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "0.0.0.0" ||
    host === "::1" ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  ) {
    throw new Error(
      "For safety, EclipseX revamped cannot open local or private network addresses."
    );
  }

  return url.toString();
}

// WebSocket connection.
server.on("upgrade", (req, socket, head) => {
  if (req.url !== "/browser") {
    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
    return;
  }

  // No authentication required.
  wss.handleUpgrade(req, socket, head, ws => {
    wss.emit("connection", ws, req);
  });
});

wss.on("connection", async ws => {
  let context = null;
  let activePage = null;
  let pages = [];
  let screenshotTimer = null;
  let screenshotBusy = false;
  let closed = false;
  let actionQueue = Promise.resolve();

  const send = data => {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify(data));
    }
  };

  const pageInfo = () => pages.map((page, index) => ({
    id: String(index),
    title: page.isClosed()
      ? "Closed tab"
      : (page.__eclipseTitle || "New tab"),
    url: page.isClosed() ? "" : page.url(),
    active: page === activePage
  }));

  const publishState = () => {
    send({
      type: "state",
      tabs: pageInfo()
    });
  };

  async function attachPage(page) {
    page.on("framenavigated", async frame => {
      if (frame === page.mainFrame()) {
        try {
          page.__eclipseTitle = await page.title();
        } catch {}

        publishState();
      }
    });

    page.on("domcontentloaded", async () => {
      try {
        page.__eclipseTitle = await page.title();
      } catch {}

      publishState();
    });

    page.on("close", () => {
      pages = pages.filter(item => item !== page);

      if (activePage === page) {
        activePage = pages[0] || null;
      }

      publishState();
    });

    page.on("download", download => {
      send({
        type: "notice",
        message: `Download started: ${download.suggestedFilename()}`
      });
    });
  }

  async function makePage(url = "about:blank") {
    if (pages.length >= 8) {
      throw new Error("Maximum of 8 tabs per session.");
    }

    const page = await context.newPage();

    page.setDefaultTimeout(15000);

    await attachPage(page);

    pages.push(page);
    activePage = page;

    if (url !== "about:blank") {
      try {
        await page.goto(url, {
          waitUntil: "domcontentloaded",
          timeout: 30000
        });
      } catch (error) {
        send({
          type: "notice",
          message: `Page load: ${error.message.slice(0, 180)}`
        });
      }
    }

    try {
      page.__eclipseTitle = await page.title();
    } catch {}

    publishState();

    return page;
  }

  try {
    // Reuse the shared Chromium process.
    const sharedBrowser = await getBrowser();

    if (closed || ws.readyState !== 1) return;

    // Each connection gets its own isolated session.
    context = await sharedBrowser.newContext({
      viewport: {
        width: 1920,
        height: 1080
      },
      deviceScaleFactor: 1,
      acceptDownloads: true,
      ignoreHTTPSErrors: false
    });

    // Show the browser immediately.
    await makePage("about:blank");

    send({ type: "ready" });

    // Load Google after the browser is ready.
    void activePage.goto("https://www.google.com", {
      waitUntil: "domcontentloaded",
      timeout: 30000
    }).then(async () => {
      if (activePage && !activePage.isClosed()) {
        try {
          activePage.__eclipseTitle = await activePage.title();
        } catch {}

        publishState();
      }
    }).catch(error => {
      send({
        type: "notice",
        message: `Start page: ${error.message.slice(0, 180)}`
      });
    });

    // Screenshot streaming.
    screenshotTimer = setInterval(async () => {
      if (
        closed ||
        screenshotBusy ||
        !activePage ||
        activePage.isClosed() ||
        ws.readyState !== 1 ||
        ws.bufferedAmount > 2 * 1024 * 1024
      ) {
        return;
      }

      screenshotBusy = true;

      try {
        const imageBuffer = await activePage.screenshot({
          type: "jpeg",
          quality: 90,
          animations: "disabled",
          timeout: 17000
        });

        if (ws.readyState === 1 && !closed) {
          ws.send(imageBuffer, { binary: true });
        }
      } catch {
        // Ignore temporary screenshot errors.
      } finally {
        screenshotBusy = false;
      }
    }, 0.1);

  } catch (error) {
    send({
      type: "fatal",
      message: `Could not start Chromium: ${error.message}`
    });

    ws.close();

    if (context) {
      await context.close().catch(() => {});
    }

    return;
  }

  // Handle browser actions in sequence.
  ws.on("message", raw => {
    actionQueue = actionQueue.then(async () => {
      if (closed) return;

      let msg;

      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      try {
        switch (msg.action) {

          case "navigate": {
            const url = safeWebUrl(msg.url);

            if (!activePage || activePage.isClosed()) {
              await makePage(url);
            } else {
              await activePage.goto(url, {
                waitUntil: "domcontentloaded",
                timeout: 30000
              });

              try {
                activePage.__eclipseTitle = await activePage.title();
              } catch {}

              publishState();
            }

            break;
          }

          case "newTab":
            await makePage("https://www.google.com");
            break;

          case "switchTab": {
            const page = pages[Number(msg.id)];

            if (page && !page.isClosed()) {
              activePage = page;
              await page.bringToFront();
              publishState();
            }

            break;
          }

          case "closeTab": {
            const page = pages[Number(msg.id)];

            if (page && pages.length > 1) {
              await page.close();
            } else if (page) {
              await page.goto("about:blank");
            }

            publishState();
            break;
          }

          case "back":
            if (activePage) {
              await activePage.goBack({
                waitUntil: "domcontentloaded",
                timeout: 15000
              }).catch(() => {});

              publishState();
            }
            break;

          case "forward":
            if (activePage) {
              await activePage.goForward({
                waitUntil: "domcontentloaded",
                timeout: 15000
              }).catch(() => {});

              publishState();
            }
            break;

          case "reload":
            if (activePage) {
              await activePage.reload({
                waitUntil: "domcontentloaded",
                timeout: 30000
              }).catch(() => {});

              publishState();
            }
            break;

          case "click":
            if (
              activePage &&
              Number.isFinite(Number(msg.x)) &&
              Number.isFinite(Number(msg.y))
            ) {
              const x = Math.max(0, Math.min(Number(msg.x), 1919));
              const y = Math.max(0, Math.min(Number(msg.y), 1079));

              await activePage.mouse.click(x, y);
            }
            break;

          case "scroll":
            if (activePage) {
              await activePage.mouse.wheel(
                Number(msg.dx) || 0,
                Number(msg.dy) || 0
              );
            }
            break;

          case "key":
            if (
              activePage &&
              typeof msg.key === "string" &&
              msg.key.length <= 40
            ) {
              await activePage.keyboard.press(msg.key);
            }
            break;

          case "type":
            if (activePage && typeof msg.text === "string") {
              await activePage.keyboard.type(
                msg.text.slice(0, 2000),
                { delay: 2 }
              );
            }
            break;

          case "viewport":
            if (activePage) {
              const width = Math.max(
                800,
                Math.min(1920, Number(msg.width) || 1920)
              );

              const height = Math.max(
                500,
                Math.min(1200, Number(msg.height) || 1080)
              );

              await activePage.setViewportSize({
                width,
                height
              });
            }
            break;
        }
      } catch (error) {
        send({
          type: "notice",
          message: String(error.message || error).slice(0, 220)
        });
      }
    }).catch(error => {
      send({
        type: "notice",
        message: String(error.message || error).slice(0, 220)
      });
    });
  });

  ws.on("close", async () => {
    closed = true;
    clearInterval(screenshotTimer);

    // Close this session, NOT shared Chromium.
    if (context) {
      await context.close().catch(() => {});
    }
  });

  ws.on("error", error => {
    console.error(`[${APP_NAME}] WebSocket error:`, error.message);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`${APP_NAME} running on port ${PORT}`);
});