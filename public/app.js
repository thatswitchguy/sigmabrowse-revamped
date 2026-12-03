const $ = id => document.getElementById(id);

const login = $("login");
const app = $("browser-app");
const screen = $("screen");
const address = $("address");
const tabsEl = $("tabs");
const loading = $("loading");
const statusEl = $("status");
const toastEl = $("toast");

let socket;
let peer;
let controls;
let toastTimer;
let ready = false;
let pointerLocked = false;

const REMOTE_WIDTH = 1280;
const REMOTE_HEIGHT = 720;

// Mini cursor shown over the remote screen while Pointer Lock is active.
const miniCursor = document.createElement("div");
miniCursor.id = "remote-mini-cursor";
miniCursor.innerHTML = "<span></span>";

const cursorStyle = document.createElement("style");
cursorStyle.textContent = `
  #remote-mini-cursor {
    position: fixed;
    display: none;
    width: 14px;
    height: 14px;
    border: 1px solid white;
    border-radius: 50%;
    box-shadow: 0 0 3px black;
    pointer-events: none;
    z-index: 999999;
    transform: translate(-50%, -50%);
  }

  #remote-mini-cursor span {
    position: absolute;
    width: 4px;
    height: 4px;
    background: white;
    border: 1px solid black;
    border-radius: 50%;
    left: 50%;
    top: 50%;
    transform: translate(-50%, -50%);
  }
`;

document.head.appendChild(cursorStyle);
document.body.appendChild(miniCursor);

let miniCursorX = 0;
let miniCursorY = 0;

function centreMiniCursor() {
  const rect = screen.getBoundingClientRect();

  miniCursorX = rect.left + rect.width / 2;
  miniCursorY = rect.top + rect.height / 2;

  miniCursor.style.left = `${miniCursorX}px`;
  miniCursor.style.top = `${miniCursorY}px`;
}

function showToast(message) {
  toastEl.textContent = message;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), 3200);
}

function send(action, extra = {}) {
  if (controls?.readyState === "open") {
    controls.send(JSON.stringify({ action, ...extra }));
  } else {
    showToast("Browser controls are not connected yet.");
  }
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

async function startWebRTC() {
  peer = new RTCPeerConnection({
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" }
    ]
  });

  peer.addTransceiver("video", { direction: "recvonly" });
  controls = peer.createDataChannel("controls");

  controls.addEventListener("open", () => {
    statusEl.textContent = "WebRTC connected";
  });

  controls.addEventListener("close", () => {
    statusEl.textContent = "Controls disconnected";
  });

  peer.addEventListener("track", event => {
    const stream = event.streams?.[0] || new MediaStream([event.track]);

    screen.srcObject = stream;
    screen.style.display = "block";
    screen.classList.remove("hidden");

    screen.play().then(() => {
      loading.classList.add("hidden");
      statusEl.textContent = "Video playing";
    }).catch(error => {
      showToast("Video playback error: " + error.message);
    });
  });

  peer.addEventListener("connectionstatechange", () => {
    const state = peer.connectionState;
    statusEl.textContent = `WebRTC: ${state}`;

    if (state === "failed") {
      showToast("WebRTC connection failed. Check your network or TURN configuration.");
    }
  });

  const offer = await peer.createOffer();
  await peer.setLocalDescription(offer);
  await waitForIce(peer);

  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({
      type: "offer",
      offer: peer.localDescription
    }));
  }
}

function connectBrowser() {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(`${protocol}//${location.host}/browser`);

  statusEl.textContent = "Connecting to remote browser…";

  socket.addEventListener("open", () => {
    statusEl.textContent = "Connected to server";
  });

  socket.addEventListener("message", async event => {
    let message;

    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }

    if (message.type === "ready") {
      ready = true;
      loading.classList.remove("hidden");
      loading.querySelector("span:last-child").textContent =
        "Establishing WebRTC video…";

      try {
        await startWebRTC();
      } catch (error) {
        showToast(`WebRTC setup failed: ${error.message}`);
      }
    }

    if (message.type === "answer") {
      try {
        await peer.setRemoteDescription(
          new RTCSessionDescription(message.answer)
        );
      } catch (error) {
        showToast(`WebRTC answer failed: ${error.message}`);
      }
    }

    if (message.type === "state") {
      renderTabs(message.tabs || []);
      const active = (message.tabs || []).find(tab => tab.active);
      if (active) address.value = active.url || "";
    }

    if (message.type === "notice") {
      showToast(message.message);
    }

    if (message.type === "rtc-state") {
      statusEl.textContent = `WebRTC: ${message.state}`;
    }

    if (message.type === "fatal") {
      loading.classList.add("hidden");
      $("fatal").textContent = message.message;
      $("fatal").classList.remove("hidden");
      statusEl.textContent = "Browser failed";
    }
  });

  socket.addEventListener("close", () => {
    ready = false;
    statusEl.textContent = "Disconnected — refresh to reconnect";
    try { peer?.close(); } catch {}
  });

  socket.addEventListener("error", () => {
    statusEl.textContent = "Connection error";
  });
}

function renderTabs(tabs) {
  tabsEl.replaceChildren();

  tabs.forEach(tab => {
    const button = document.createElement("button");
    button.className = `tab${tab.active ? " active" : ""}`;
    button.type = "button";

    const title = document.createElement("span");
    title.className = "tab-title";
    title.textContent = tab.title || "New tab";

    const close = document.createElement("button");
    close.className = "tab-close";
    close.type = "button";
    close.textContent = "×";
    close.title = "Close tab";

    close.addEventListener("click", event => {
      event.stopPropagation();
      send("closeTab", { id: tab.id });
    });

    button.append(title, close);
    button.addEventListener("click", () => {
      send("switchTab", { id: tab.id });
    });

    tabsEl.append(button);
  });
}

function navigate(value) {
  const text = value.trim();
  if (!text) return;

  send("navigate", { url: text });
  address.blur();
}

$("address-form").addEventListener("submit", event => {
  event.preventDefault();
  navigate(address.value);
});

$("back").addEventListener("click", () => send("back"));
$("forward").addEventListener("click", () => send("forward"));
$("reload").addEventListener("click", () => send("reload"));
$("home").addEventListener("click", () => navigate("https://www.google.com"));
$("new-tab").addEventListener("click", () => send("newTab"));
$("new-tab-toolbar").addEventListener("click", () => send("newTab"));

$("logout").addEventListener("click", () => {
  try { socket?.close(); } catch {}
  try { peer?.close(); } catch {}
  document.exitPointerLock?.();
  location.reload();
});

function imageCoordinates(event) {
  const rect = screen.getBoundingClientRect();

  return {
    x: Math.round((event.clientX - rect.left) / rect.width * REMOTE_WIDTH),
    y: Math.round((event.clientY - rect.top) / rect.height * REMOTE_HEIGHT)
  };
}

// Click once to focus the remote page and request Pointer Lock.
// While locked, mouse buttons are sent by the handlers below instead.
screen.addEventListener("click", async event => {
  if (pointerLocked) return;

  send("click", imageCoordinates(event));

  if (document.pointerLockElement !== screen) {
    try {
      await screen.requestPointerLock();
    } catch (error) {
      showToast("Could not lock mouse: " + error.message);
    }
  }
});

document.addEventListener("pointerlockchange", () => {
  pointerLocked = document.pointerLockElement === screen;
  if (pointerLocked) {
    centreMiniCursor();
    miniCursor.style.display = "block";
  } else {
    miniCursor.style.display = "none";
  }

  if (pointerLocked) {
    statusEl.textContent = "Mouse locked — press ESC to unlock";
  } else {
    // Release any remote buttons in case lock was lost while a button was held.
    for (const button of ["left", "middle", "right"]) {
      send("pointerUp", { button });
    }

    statusEl.textContent = controls?.readyState === "open"
      ? "Mouse unlocked"
      : "Controls disconnected";
  }
});


// Send relative mouse movement to the remote browser.
document.addEventListener("mousemove", event => {
  if (!pointerLocked) return;

  const rect = screen.getBoundingClientRect();

  miniCursorX = Math.max(
    rect.left,
    Math.min(rect.right, miniCursorX + event.movementX)
  );

  miniCursorY = Math.max(
    rect.top,
    Math.min(rect.bottom, miniCursorY + event.movementY)
  );

  miniCursor.style.left = `${miniCursorX}px`;
  miniCursor.style.top = `${miniCursorY}px`;

  if (!rect.width || !rect.height) return;

  const dx = event.movementX * (REMOTE_WIDTH / rect.width);
  const dy = event.movementY * (REMOTE_HEIGHT / rect.height);

  if (dx === 0 && dy === 0) return;

  send("pointerMove", { dx, dy });
});


// Send mouse buttons.
document.addEventListener("mousedown", event => {
  if (!pointerLocked) return;

  event.preventDefault();

  const button = ["left", "middle", "right"][event.button];
  if (button) send("pointerDown", { button });
});

document.addEventListener("mouseup", event => {
  if (!pointerLocked) return;

  event.preventDefault();

  const button = ["left", "middle", "right"][event.button];
  if (button) send("pointerUp", { button });
});

screen.addEventListener("contextmenu", event => {
  if (pointerLocked) event.preventDefault();
});

screen.addEventListener("wheel", event => {
  event.preventDefault();

  send("scroll", {
    dx: event.deltaX,
    dy: event.deltaY
  });
}, { passive: false });

document.addEventListener("keydown", event => {
  if (event.target === address || event.target === $("password")) {
    if (event.target === address && event.key === "Escape") {
      address.blur();
    }
    return;
  }

  // Escape is reserved for the browser's native Pointer Lock release.
  if (pointerLocked && event.key === "Escape") return;

  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "l") {
    event.preventDefault();
    address.focus();
    address.select();
    return;
  }

  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "t") {
    event.preventDefault();
    send("newTab");
    return;
  }

  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "w") {
    event.preventDefault();
    const active = tabsEl.querySelector(".tab.active");
    if (active) active.querySelector(".tab-close").click();
    return;
  }

  const allowed = [
    "Enter", "Tab", "Escape", "Delete",
    "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
    "Home", "End", "PageUp", "PageDown", " "
  ];

  if (
    allowed.includes(event.key) ||
    /^F\d{1,2}$/.test(event.key) ||
    event.key.length === 1
  ) {
    event.preventDefault();

    send("key", {
      key: event.key === " " ? "Space" : event.key
    });
  }
});

login.classList.add("hidden");
app.classList.remove("hidden");
connectBrowser();