'use strict';

const dialog = document.querySelector('#viewer');
const gallery = document.querySelector('.gallery');
const canvas = document.querySelector('#view');
const message = document.querySelector('#viewer-message');
const gyroButton = document.querySelector('#gyro');
const gyroStatus = document.querySelector('#gyro-status');
const zoomIn = document.querySelector('#zoom-in');
const zoomOut = document.querySelector('#zoom-out');
const degrees = Math.PI / 180;
const minFov = 24;
const maxFov = 88;
const pointers = new Map();

let renderer;
let scene;
let textureReady = false;
let pendingImage;
let lastZoom = 0;
let renderFrame = 0;
let yaw = 0;
let pitch = 0;
let fov = maxFov;
let gyro = null;
let gyroStatusTimer;

function createRenderer() {
  const gl = canvas.getContext('webgl', { alpha: false, antialias: false, depth: false });
  if (!gl) throw new Error('WebGL unavailable');

  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader);
      throw new Error('Panorama shader compilation failed');
    }
    return shader;
  }

  const vertex = compile(gl.VERTEX_SHADER, `
    attribute vec2 position;
    uniform vec2 lens;
    uniform mat3 camera;
    varying highp vec3 direction;
    void main() {
      direction = camera * vec3(position * lens, 1.0);
      gl_Position = vec4(position, 0.0, 1.0);
    }
  `);
  const fragment = compile(gl.FRAGMENT_SHADER, `
    #ifdef GL_FRAGMENT_PRECISION_HIGH
      precision highp float;
    #else
      precision mediump float;
    #endif
    varying highp vec3 direction;
    uniform sampler2D panorama;
    void main() {
      vec3 ray = normalize(direction);
      float u = atan(ray.x, ray.z) / 6.28318530718 + 0.5;
      float v = 0.5 - asin(clamp(ray.y, -1.0, 1.0)) / 3.14159265359;
      gl_FragColor = texture2D(panorama, vec2(u, v));
    }
  `);

  const program = gl.createProgram();
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Panorama shader link failed');
  gl.useProgram(program);

  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, 'position');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

  const lens = gl.getUniformLocation(program, 'lens');
  const camera = gl.getUniformLocation(program, 'camera');
  const maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  let texture;

  function clear() {
    if (texture) gl.deleteTexture(texture);
    texture = null;
    gl.clearColor(0.10, 0.17, 0.13, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  return {
    maxTextureSize,
    clear,
    upload(image) {
      const nextTexture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, nextTexture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, image);
        if (gl.getError() !== gl.NO_ERROR) throw new Error('Panorama texture upload failed');
      } catch (error) {
        gl.deleteTexture(nextTexture);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        throw error;
      }
      if (texture) gl.deleteTexture(texture);
      texture = nextTexture;
    },
    draw(matrix) {
      const cssWidth = Math.max(1, canvas.clientWidth);
      const cssHeight = Math.max(1, canvas.clientHeight);
      const ratio = Math.min(window.devicePixelRatio || 1, Math.sqrt(4200000 / (cssWidth * cssHeight)));
      const width = Math.round(cssWidth * ratio);
      const height = Math.round(cssHeight * ratio);
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      gl.viewport(0, 0, width, height);
      const scale = Math.tan(fov * degrees / 2);
      gl.uniform2f(lens, scale * width / height, scale);
      gl.uniformMatrix3fv(camera, false, matrix);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
  };
}

function axisRotation(axis, angle) {
  const half = angle * degrees / 2;
  const quaternion = [0, 0, 0, Math.cos(half)];
  quaternion[axis] = Math.sin(half);
  return quaternion;
}

function multiplyRotation([ax, ay, az, aw], [bx, by, bz, bw]) {
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

function inverseRotation([x, y, z, w]) {
  return [-x, -y, -z, w];
}

function manualRotation() {
  return multiplyRotation(axisRotation(1, -yaw), axisRotation(0, pitch));
}

function cameraMatrix(rotation) {
  // The lens looks along local -Z. Reflect world Z for the panorama's longitude.
  const inverse = inverseRotation(rotation);
  return [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, -1, 0]].flatMap(vector => {
    const [x, y, z] = multiplyRotation(multiplyRotation(rotation, vector), inverse);
    return [x, y, -z];
  });
}

function scheduleDraw() {
  if (renderFrame || !textureReady || !dialog.open) return;
  renderFrame = requestAnimationFrame(() => {
    renderFrame = 0;
    if (textureReady && dialog.open) renderer.draw(cameraMatrix(gyro?.rotation ?? manualRotation()));
  });
}

function inform(text = '') {
  message.textContent = text;
  message.hidden = !text;
}

function showGyroStatus(text = '', duration = 0) {
  clearTimeout(gyroStatusTimer);
  gyroStatus.textContent = text;
  if (duration) gyroStatusTimer = setTimeout(() => showGyroStatus(), duration);
}

function cancelImages() {
  pendingImage?.removeAttribute('src');
  pendingImage = null;
  cancelAnimationFrame(renderFrame);
  renderFrame = 0;
}

async function loadPanorama() {
  if (renderer.maxTextureSize < 4096) {
    inform('当前设备的 WebGL 纹理尺寸不足，无法显示此全景。');
    return;
  }
  const { detail, panorama } = scene.dataset;
  const canUpgrade = detail && renderer.maxTextureSize >= 8192;
  // Online, make the smaller sphere interactive before requesting the original.
  // On disk the original needs no network transfer.
  const sources = !canUpgrade ? [panorama] :
    location.protocol === 'file:' ? [detail, panorama] : [panorama, detail];
  for (const source of sources) {
    const image = new Image();
    pendingImage = image;
    const current = () => pendingImage === image && dialog.open;
    image.decoding = 'async';
    image.fetchPriority = textureReady ? 'auto' : 'high';
    if (!textureReady) inform(source === detail ? '正在加载原图…' : '正在加载全景…');
    try {
      image.src = source;
      await image.decode();
      if (!current()) return;
      const width = image.naturalWidth;
      if (width !== 2 * image.naturalHeight || (width & (width - 1)) !== 0) {
        throw new Error('Expected a power-of-two 2:1 panorama');
      }

      // Wait for a pause in dragging or zooming before replacing the texture.
      while (textureReady && (pointers.size || performance.now() - lastZoom < 160)) {
        await new Promise(resolve => setTimeout(resolve, 80));
        if (!current()) return;
      }
      renderer.upload(image);
      renderer.draw(cameraMatrix(gyro?.rotation ?? manualRotation()));
      if (!textureReady) {
        await new Promise(requestAnimationFrame);
        if (!current()) return;
        renderer.draw(cameraMatrix(gyro?.rotation ?? manualRotation()));
        textureReady = true;
        inform();
      }
      pendingImage = null;
      if (source === detail) return;
    } catch {
      if (!current()) return;
      pendingImage = null;
    }
  }
  if (!textureReady) inform('全景加载失败，请检查网络或图片文件后重新打开。');
  else if (!gyro && !gyroStatus.textContent) showGyroStatus('当前使用兼容画质。', 3000);
}

function openScene(card) {
  if (scene) endScene();
  scene = card;
  yaw = Number(card.dataset.yaw) || 0;
  pitch = 0;
  document.querySelector('#scene-name').textContent = card.querySelector('.photo-title').textContent;
  document.querySelector('#scene-info').textContent = card.querySelector('small')?.textContent ?? '';
  inform('正在加载全景…');
  dialog.showModal();
  setZoom(maxFov);
  try {
    renderer ??= createRenderer();
    loadPanorama();
  } catch {
    inform('当前浏览器无法启动 WebGL 全景，请启用图形加速或换用支持 WebGL 的浏览器。');
  }
}

function endScene() {
  scene = null;
  textureReady = false;
  pointers.clear();
  cancelImages();
  stopGyro();
  renderer?.clear();
}

function setZoom(value) {
  lastZoom = performance.now();
  fov = Math.max(minFov, Math.min(maxFov, value));
  zoomIn.disabled = fov === minFov;
  zoomOut.disabled = fov === maxFov;
  scheduleDraw();
}

function viewHeading(matrix) {
  // Directly above or below, the forward ray has no horizontal heading.
  // Use the screen's right edge there to avoid an arbitrary half-turn.
  const [rightX, , rightZ, , , , x, , z] = matrix;
  return (Math.hypot(x, z) < 0.01
    ? Math.atan2(-rightZ, rightX)
    : Math.atan2(x, z)) / degrees;
}

function syncManualView() {
  if (!gyro?.rotation) return;
  const matrix = cameraMatrix(gyro.rotation);
  yaw = viewHeading(matrix);
  pitch = Math.asin(Math.max(-1, Math.min(1, matrix[7]))) / degrees;
}

function look(deltaYaw, deltaPitch) {
  syncManualView();
  yaw = (yaw + deltaYaw) % 360;
  pitch = Math.max(-90, Math.min(90, pitch + deltaPitch));
  if (gyro?.sensorRotation) {
    // A drag resets the viewing offset while leaving direction tracking active.
    gyro.rotation = manualRotation();
    gyro.alignment = multiplyRotation(gyro.rotation, inverseRotation(gyro.sensorRotation));
  }
  scheduleDraw();
}

function pinchDistance() {
  const [a, b] = pointers.values();
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function onOrientation(event) {
  if (!gyro || ![event.alpha, event.beta, event.gamma].every(Number.isFinite)) return;
  const angle = screen.orientation?.angle ?? window.orientation ?? 0;
  // Device orientation uses intrinsic Z-X'-Y'' rotations. Map that frame to
  // the camera's upright axes, then account for the screen's display rotation.
  const device = multiplyRotation(
    multiplyRotation(axisRotation(1, event.alpha), axisRotation(0, event.beta)),
    axisRotation(2, -event.gamma),
  );
  const camera = multiplyRotation(
    multiplyRotation(device, axisRotation(0, -90)), axisRotation(2, -angle),
  );
  gyro.sensorRotation = camera;
  if (!gyro.alignment) {
    // Keep the visitor's heading, but use the physical tilt from sample one.
    gyro.alignment = axisRotation(1, viewHeading(cameraMatrix(camera)) - yaw);
    clearTimeout(gyro.timer);
    gyroButton.setAttribute('aria-pressed', 'true');
    showGyroStatus('陀螺仪已开启，转动手机即可环顾。', 2800);
  }
  gyro.rotation = multiplyRotation(gyro.alignment, camera);
  scheduleDraw();
}

function stopGyro(status = '', duration = 0) {
  window.removeEventListener('deviceorientation', onOrientation);
  clearTimeout(gyro?.timer);
  gyro = null;
  gyroButton.setAttribute('aria-pressed', 'false');
  showGyroStatus(status, duration);
}

async function toggleGyro() {
  if (gyro) {
    syncManualView();
    stopGyro('陀螺仪已关闭，仍可滑动查看。', 2800);
    scheduleDraw();
    return;
  }
  if (!window.isSecureContext) {
    showGyroStatus('当前是局域网 HTTP 预览，陀螺仪需要安全连接。仍可滑动查看。');
    return;
  }
  const orientation = window.DeviceOrientationEvent;
  if (!orientation) {
    showGyroStatus('此浏览器没有提供方向传感器。仍可拖动或滑动查看。');
    return;
  }
  const request = {};
  gyro = request;
  showGyroStatus('正在等待手机方向数据…');
  try {
    if (typeof orientation.requestPermission === 'function') {
      const result = await orientation.requestPermission();
      if (gyro !== request || !dialog.open) return;
      if (result !== 'granted') {
        stopGyro('手机方向权限未开启。仍可滑动查看。');
        return;
      }
    }
    window.addEventListener('deviceorientation', onOrientation);
    gyro.timer = setTimeout(() => stopGyro('未收到手机方向数据。仍可拖动或滑动查看。'), 4000);
  } catch {
    if (gyro === request) stopGyro('无法读取手机方向权限。仍可滑动查看。');
  }
}

gallery.addEventListener('click', event => {
  const card = event.target.closest('[data-panorama]');
  if (card) openScene(card);
});
const closeButton = document.querySelector('#close-viewer');
closeButton.addEventListener('click', () => dialog.close());
// Some mobile browsers suppress the synthetic click immediately after a swipe.
closeButton.addEventListener('touchend', event => {
  if (event.touches.length || event.changedTouches.length !== 1) return;
  const touch = event.changedTouches[0];
  if (document.elementFromPoint(touch.clientX, touch.clientY) !== closeButton) return;
  event.preventDefault();
  dialog.close();
}, { passive: false });
dialog.addEventListener('close', () => {
  if (!dialog.open) endScene();
});
gyroButton.addEventListener('click', toggleGyro);
zoomIn.addEventListener('click', () => setZoom(fov / 1.2));
zoomOut.addEventListener('click', () => setZoom(fov * 1.2));

canvas.addEventListener('pointerdown', event => {
  if ((!textureReady && !pendingImage) || event.button !== 0 || pointers.size >= 2) return;
  canvas.setPointerCapture(event.pointerId);
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
});
canvas.addEventListener('pointermove', event => {
  const previous = pointers.get(event.pointerId);
  if (!previous) return;
  const pinching = pointers.size === 2;
  const oldDistance = pinching ? pinchDistance() : 0;
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (!textureReady) return;
  if (pinching) {
    const distance = pinchDistance();
    if (oldDistance > 0 && distance > 0) {
      setZoom(2 * Math.atan(Math.tan(fov * degrees / 2) * oldDistance / distance) / degrees);
    }
    return;
  }
  const sensitivity = fov / Math.max(canvas.clientHeight, 1);
  look((previous.x - event.clientX) * sensitivity, (event.clientY - previous.y) * sensitivity);
});
for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  canvas.addEventListener(name, event => pointers.delete(event.pointerId));
}
canvas.addEventListener('wheel', event => {
  if (!textureReady) return;
  event.preventDefault();
  const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
  setZoom(fov * Math.exp(event.deltaY * multiplier * 0.0015));
}, { passive: false });
dialog.addEventListener('keydown', event => {
  if (!textureReady || event.ctrlKey || event.metaKey || event.altKey) return;
  switch (event.key) {
    case 'ArrowLeft': look(-7, 0); break;
    case 'ArrowRight': look(7, 0); break;
    case 'ArrowUp': look(0, 7); break;
    case 'ArrowDown': look(0, -7); break;
    case '+':
    case '=': setZoom(fov / 1.2); break;
    case '-': setZoom(fov * 1.2); break;
    default: return;
  }
  event.preventDefault();
});

new ResizeObserver(scheduleDraw).observe(canvas);
canvas.addEventListener('webglcontextlost', event => {
  event.preventDefault();
  textureReady = false;
  renderer = null;
  cancelImages();
  if (dialog.open) inform('正在恢复全景显示…');
});
canvas.addEventListener('webglcontextrestored', () => {
  if (!dialog.open || !scene) return;
  try {
    renderer = createRenderer();
    loadPanorama();
  } catch {
    inform('无法恢复全景显示，请刷新页面后再试。');
  }
});
