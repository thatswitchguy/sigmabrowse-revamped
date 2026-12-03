const express = require("express");
const http = require("http");
const path = require("path");
const { execFileSync } = require("child_process");
const { chromium } = require("playwright-core");
const { WebSocketServer } = require("ws");
const wrtc = require("@roamhq/wrtc");
const sharp = require("sharp");

const APP_NAME = "EclipseX revamped";
const PORT = Number(process.env.PORT || 3000);
const WIDTH = 1280;
const HEIGHT = 720;
const FPS = 60;

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 1024 * 1024,
  perMessageDeflate: false
});

let browser;
let browserPromise;

app.disable("x-powered-by");
app.use(express.json({ limit: "10kb" }));

function findChromium() {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;

  for (const name of ["chromium", "chromium-browser", "google-chrome"]) {
    try {
      const result = execFileSync("which", [name], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      }).trim();

      if (result) return result;
    } catch {}
  }
}

async function getBrowser() {
  if (browser?.isConnected()) return browser;
  if (browserPromise) return browserPromise;

  browserPromise = chromium.launch({
    headless: true,
    ...(findChromium() ? { executablePath: findChromium() } : {}),
    timeout: 60000,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check"
    ]
  }).then(instance => {
    browser = instance;

    instance.on("disconnected", () => {
      browser = null;
      browserPromise = null;
    });

    return instance;
  }).catch(error => {
    browserPromise = null;
    throw error;
  });

  return browserPromise;
}

getBrowser().catch(error => console.error("Chromium:", error.message));

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    chromium: Boolean(browser?.isConnected()),
    transport: "WebRTC"
  });
});

app.use(express.static(path.join(__dirname, "public"), {
  index: "index.html"
}));

function safeWebUrl(input) {
  const value = String(input || "").trim();
  if (!value) throw new Error("Enter a website or search term.");

  let url;

  try {
    url = new URL(value);
  } catch {
    if (/^(www\.)?[^\s.]+(\.[^\s.]+)+(\/.*)?$/i.test(value)) {
      url = new URL(`https://${value}`);
    } else {
      url = new URL(
        `https://www.google.com/search?q=${encodeURIComponent(value)}`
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
    throw new Error("Local and private network addresses are blocked.");
  }

  return url.toString();
}

function waitForIce(pc) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();

  return new Promise(resolve => {
    const timeout = setTimeout(resolve, 10000);

    pc.addEventListener("icegatheringstatechange", () => {
      if (pc.iceGatheringState === "complete") {
        clearTimeout(timeout);
        resolve();
      }
    });
  });
}

function rgbToI420(rgb, width, height) {
  const ySize = width * height;
  const uvWidth = width >> 1;
  const uvHeight = height >> 1;
  const uvSize = uvWidth * uvHeight;
  const output = Buffer.alloc(ySize + uvSize * 2);

  let yIndex = 0;
  let uIndex = ySize;
  let vIndex = ySize + uvSize;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const r = rgb[i];
      const g = rgb[i + 1];
      const b = rgb[i + 2];

      output[yIndex++] = Math.max(0, Math.min(255,
        ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16
      ));

      if ((x & 1) === 0 && (y & 1) === 0) {
        output[uIndex++] = Math.max(0, Math.min(255,
          ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128
        ));

        output[vIndex++] = Math.max(0, Math.min(255,
          ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128
        ));
      }
    }
  }

  return output;
}

server.on("upgrade", (req, socket, head) => {
  if (req.url !== "/browser") {
    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, ws => {
    wss.emit("connection", ws, req);
  });
});

wss.on("connection", async ws => {
  let context;
  let activePage;
  let pages = [];
  let peer;
  let videoSource;
  let videoTrack;
  let captureTimer;
  let captureBusy = false;
  let closed = false;
  let dataChannel;

  // Remote mouse position, in 1280x720 browser coordinates.
  let pointerX = WIDTH / 2;
  let pointerY = HEIGHT / 2;

  const send = data => {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify(data));
    }
  };

  function publishState() {
    send({
      type: "state",
      tabs: pages.map((page, index) => ({
        id: String(index),
        title: page.isClosed() ? "Closed tab" : (page.__title || "New tab"),
        url: page.isClosed() ? "" : page.url(),
        active: page === activePage
      }))
    });
  }

  async function attachPage(page) {
    const update = async () => {
      try {
        page.__title = await page.title();
      } catch {}

      publishState();
    };

    page.on("domcontentloaded", update);

    page.on("framenavigated", frame => {
      if (frame === page.mainFrame()) void update();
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
      throw new Error("Maximum of 8 tabs.");
    }

    const page = await context.newPage();
    page.setDefaultTimeout(15000);

    await attachPage(page);

    pages.push(page);
    activePage = page;

    if (url !== "about:blank") {
      await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: 30000
      }).catch(error => {
        send({
          type: "notice",
          message: error.message.slice(0, 180)
        });
      });
    }

    try {
      page.__title = await page.title();
    } catch {}

    publishState();
    return page;
  }

  async function startVideo() {
    videoSource = new wrtc.nonstandard.RTCVideoSource();
    videoTrack = videoSource.createTrack();

    peer = new wrtc.RTCPeerConnection({
      iceServers: [
        { urls: "stun:stun.l.google.com:19302" },
        { urls: "stun:stun1.l.google.com:19302" }
      ]
    });

    const mediaStream = new wrtc.MediaStream();
    mediaStream.addTrack(videoTrack);
    peer.addTrack(videoTrack, mediaStream);

    peer.ondatachannel = event => {
      dataChannel = event.channel;

      dataChannel.onmessage = message => {
        void handleAction(message.data);
      };
    };

    peer.onconnectionstatechange = () => {
      send({
        type: "rtc-state",
        state: peer.connectionState
      });
    };

    const capture = async () => {
      if (
        closed ||
        captureBusy ||
        !activePage ||
        activePage.isClosed() ||
        peer?.connectionState === "closed"
      ) {
        return;
      }

      captureBusy = true;

      try {
        const screenshot = await activePage.screenshot({
          type: "jpeg",
          quality: 78,
          timeout: 10000
        });

        const { data } = await sharp(screenshot)
          .resize(WIDTH, HEIGHT, { fit: "fill" })
          .removeAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });

        const frame = rgbToI420(data, WIDTH, HEIGHT);

        videoSource.onFrame({
          width: WIDTH,
          height: HEIGHT,
          data: frame
        });
      } catch {
        // Ignore temporary capture errors.
      } finally {
        captureBusy = false;
      }
    };

    captureTimer = setInterval(capture, 1000 / FPS);
    void capture();
  }

  async function handleAction(raw) {
    if (closed || !context) return;

    let msg;

    try {
      msg = JSON.parse(raw);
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
          await activePage?.goBack({
            waitUntil: "domcontentloaded"
          }).catch(() => {});

          publishState();
          break;

        case "forward":
          await activePage?.goForward({
            waitUntil: "domcontentloaded"
          }).catch(() => {});

          publishState();
          break;

        case "reload":
          await activePage?.reload({
            waitUntil: "domcontentloaded"
          }).catch(() => {});

          publishState();
          break;

        case "click":
          if (
            activePage &&
            Number.isFinite(Number(msg.x)) &&
            Number.isFinite(Number(msg.y))
          ) {
            await activePage.mouse.click(
              Math.max(0, Math.min(Number(msg.x), WIDTH - 1)),
              Math.max(0, Math.min(Number(msg.y), HEIGHT - 1))
            );
          }

          break;

        // Pointer Lock: relative mouse movement.
        case "pointerMove":
          if (
            activePage &&
            Number.isFinite(Number(msg.dx)) &&
            Number.isFinite(Number(msg.dy))
          ) {
            pointerX = Math.max(
              0,
              Math.min(WIDTH - 1, pointerX + Number(msg.dx))
            );

            pointerY = Math.max(
              0,
              Math.min(HEIGHT - 1, pointerY + Number(msg.dy))
            );

            await activePage.mouse.move(pointerX, pointerY);
          }

          break;

        case "pointerDown":
          if (
            activePage &&
            ["left", "middle", "right"].includes(msg.button)
          ) {
            await activePage.mouse.down({
              button: msg.button
            });
          }

          break;

        case "pointerUp":
          if (
            activePage &&
            ["left", "middle", "right"].includes(msg.button)
          ) {
            await activePage.mouse.up({
              button: msg.button
            });
          }

          break;

        case "scroll":
          await activePage?.mouse.wheel(
            Number(msg.dx) || 0,
            Number(msg.dy) || 0
          );

          break;

        case "key":
          if (
            typeof msg.key === "string" &&
            msg.key.length <= 40
          ) {
            await activePage?.keyboard.press(msg.key);
          }

          break;

        case "type":
          if (typeof msg.text === "string") {
            await activePage?.keyboard.type(
              msg.text.slice(0, 2000)
            );
          }

          break;
      }
    } catch (error) {
      send({
        type: "notice",
        message: String(error.message || error).slice(0, 200)
      });
    }
  }

  try {
    const sharedBrowser = await getBrowser();

    if (closed || ws.readyState !== 1) return;

    context = await sharedBrowser.newContext({
      viewport: {
        width: WIDTH,
        height: HEIGHT
      },
      deviceScaleFactor: 1,
      acceptDownloads: true
    });

    await makePage("https://www.google.com");
    await startVideo();

    send({ type: "ready" });

    ws.on("message", async raw => {
      let msg;

      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.type !== "offer" || !peer) return;

      try {
        await peer.setRemoteDescription(
          new wrtc.RTCSessionDescription(msg.offer)
        );

        const answer = await peer.createAnswer();
        await peer.setLocalDescription(answer);

        await waitForIce(peer);

        send({
          type: "answer",
          answer: peer.localDescription
        });
      } catch (error) {
        send({
          type: "fatal",
          message: `WebRTC negotiation failed: ${error.message}`
        });
      }
    });
  } catch (error) {
    send({
      type: "fatal",
      message: `Could not start Chromium/WebRTC: ${error.message}`
    });

    ws.close();
  }

  ws.on("close", async () => {
    closed = true;
    clearInterval(captureTimer);

    try { dataChannel?.close(); } catch {}
    try { videoTrack?.stop(); } catch {}
    try { peer?.close(); } catch {}
    try { await context?.close(); } catch {}
  });

  ws.on("error", error => {
    console.error("WebSocket:", error.message);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`${APP_NAME} running on port ${PORT}`);
});