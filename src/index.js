import { parse } from "opentype.js";
import { mat4, vec3 } from "webgpu-matrix";
import shaderCode from "./shader.wgsl?raw";

/** @import { PathCommand } from "opentype.js" */
/** @import { Mat4 } from "webgpu-matrix" */

/**
 * @typedef {{ x0: number; y0: number; x1: number; y1: number; x2: number; y2: number }} Curve
 * @typedef {{ x: number; y: number}} Point
 */

const BYTES_PER_FLOAT = 4;

const SIZE_MAT_4x4 = 16;

const FLOATS_PER_CURVE = 6;
const SIZE_POS = 2 * SIZE_MAT_4x4; // see struct GlyphPos
const SIZE_CURVE = 2; // see struct GlyphCurve

async function main() {
  const font = await fetchFont();
  // Set up WebGPU

  /** @type {HTMLCanvasElement} */
  const canvas = document.querySelector("canvas#main");
  if (!canvas) {
    console.error("Could not find canvas");
    return;
  }
  // Set canvas resolution for higher res
  const cssWidth = canvas.clientWidth;
  const cssHeight = canvas.clientHeight;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = cssWidth * dpr;
  canvas.height = cssHeight * dpr;

  if (!navigator.gpu) {
    console.error("WebGPU not supported on this device");
    return;
  }

  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) {
    console.error("No adapter found");
    return;
  }
  const device = await adapter.requestDevice();
  const context = canvas.getContext("webgpu");
  if (!context) {
    console.error("Could not get rendering context");
    return;
  }
  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({
    device,
    format,
  });

  const FLOATS_PER_VERTEX = 2;
  // biome-ignore format: preserve layout
  const vertexArray = new Float32Array([
    // quad
    -1.0,  1.0,
    -1.0, -1.0,
     1.0, -1.0,

     1.0, -1.0,
     1.0,  1.0,
    -1.0,  1.0,
  ])

  const vertexBuffer = device.createBuffer({
    size: vertexArray.byteLength,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(vertexBuffer, 0, vertexArray);

  const transform = mat4.identity();
  handlePanZoom(canvas, transform);

  const uniformBuffer = device.createBuffer({
    size: transform.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const text = "你的妈";
  const count = text.length;
  const glyphPosData = new Float32Array(SIZE_POS * count);
  const curveIndices = new Uint32Array(SIZE_CURVE * count);
  let curveData = new Float32Array();
  let curveIndex = 0;

  /**
   * `curveData` is a flat array, so we need to track
   * the glyph curves we've already read
   * @type Map<string, { curveIndex: number, curveCount: number  }>
   */
  const charMap = new Map();
  let x = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const glyph = font.charToGlyph(ch);
    const { xMin = 0, xMax = 0, yMin = 0, yMax = 0, advanceWidth } = glyph;

    const glyphH = yMax - yMin;
    const centerX = (xMin + xMax) / 2;
    const centerY = (yMin + yMax) / 2;
    const viewHeight = glyphH * 1.2;
    const viewWidth = (viewHeight * canvas.width) / canvas.height;

    const ortho = mat4.ortho(
      centerX - viewWidth / 2,
      centerX + viewWidth / 2,
      centerY - viewHeight / 2,
      centerY + viewHeight / 2,
      -1,
      1,
    );
    // invert the ortho, since we want
    // to get from clip space to screen space
    const proj = mat4.inverse(ortho);
    glyphPosData.set(proj, i * SIZE_POS);
    const pos = mat4.translation(vec3.create(x / 1000));
    glyphPosData.set(pos, i * SIZE_POS + SIZE_MAT_4x4);

    const curvesVal = charMap.get(ch);
    if (curvesVal) {
      const { curveIndex, curveCount } = curvesVal;
      curveIndices.set([curveIndex, curveCount], i * SIZE_CURVE);
    } else {
      const curves = convertCommandsToCurves(glyph.path.commands);

      // convert curves into float array
      for (let j = 0; j < curves.length; j++) {
        const curve = curves[j];
        curveData = f32ArraySet(
          curveData,
          [curve.x0, curve.y0, curve.x1, curve.y1, curve.x2, curve.y2],
          FLOATS_PER_CURVE * (j + curveIndex),
        );
      }
      const curveCount = curves.length;
      curveIndices.set([curveIndex, curveCount], i * SIZE_CURVE);
      charMap.set(ch, { curveIndex, curveCount });
      curveIndex += curves.length;
    }

    x += advanceWidth;
  }

  // Write all buffer data to device queue
  const curveBuffer = device.createBuffer({
    size: curveData.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(curveBuffer, 0, curveData);

  const glyphPosBuffer = device.createBuffer({
    size: glyphPosData.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(glyphPosBuffer, 0, glyphPosData);

  const glyphCurvesBuffer = device.createBuffer({
    size: curveIndices.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(glyphCurvesBuffer, 0, curveIndices);

  const module = device.createShaderModule({
    label: "main module",
    code: shaderCode,
  });

  const bindGroupLayout = device.createBindGroupLayout({
    label: "bind group layout",
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: "uniform" },
      },
      {
        // curves
        binding: 1,
        visibility: GPUShaderStage.FRAGMENT,
        buffer: { type: "read-only-storage" },
      },
      {
        // GlyphPos
        binding: 2,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: "read-only-storage" },
      },
      {
        // GlyphCurve
        binding: 3,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: "read-only-storage" },
      },
    ],
  });

  const bindGroup = device.createBindGroup({
    label: "bind group",
    layout: bindGroupLayout,
    entries: [
      {
        binding: 0,
        resource: {
          buffer: uniformBuffer,
        },
      },
      {
        binding: 1,
        resource: {
          buffer: curveBuffer,
        },
      },
      {
        binding: 2,
        resource: {
          buffer: glyphPosBuffer,
        },
      },
      {
        binding: 3,
        resource: {
          buffer: glyphCurvesBuffer,
        },
      },
    ],
  });

  const pipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [bindGroupLayout],
  });

  const arrayStride = FLOATS_PER_VERTEX * BYTES_PER_FLOAT;

  const pipeline = device.createRenderPipeline({
    label: "pipeline",
    layout: pipelineLayout,
    vertex: {
      entryPoint: "vs",
      module,
      buffers: [
        {
          arrayStride,
          attributes: [
            {
              shaderLocation: 0,
              offset: 0,
              format: "float32x2",
            },
          ],
        },
      ],
    },
    fragment: {
      entryPoint: "fs",
      module,
      targets: [{ format }],
    },
  });

  /** @type {GPURenderPassDescriptor} */
  const renderPassDescriptor = {
    label: "canvas render pass",
    colorAttachments: [
      {
        clearValue: [0.3, 0.3, 0.3, 1],
        loadOp: "clear",
        storeOp: "store",
      },
    ],
  };

  let frames = 0;

  const resetFrames = () => {
    frames = 0;
  };
  const fpsDisplay = document.querySelector("#fps");

  setInterval(() => {
    fpsDisplay.innerHTML = `FPS: ${frames}`;
    resetFrames();
  }, 1000);

  function render() {
    device.queue.writeBuffer(uniformBuffer, 0, transform);
    renderPassDescriptor.colorAttachments[0].view = context
      .getCurrentTexture()
      .createView();
    const encoder = device.createCommandEncoder({ label: "encoder" });

    const pass = encoder.beginRenderPass(renderPassDescriptor);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(6, count, 0, 0);
    pass.end();

    const commandBuffer = encoder.finish();
    device.queue.submit([commandBuffer]);
    frames++;
    requestAnimationFrame(render);
  }

  requestAnimationFrame(render);
}

main();

async function fetchFont() {
  const res = await fetch(
    "fonts/NotoSerifSC/NotoSerifSC-VariableFont_wght.ttf",
  );
  const buf = await res.arrayBuffer();
  const font = parse(buf);
  return font;
}

/**
 * @param {PathCommand[]} commands
 * @returns Curve[]
 */
function convertCommandsToCurves(commands) {
  /** @type Curve[] */
  const curves = [];
  let xCurr = 0,
    yCurr = 0,
    xStart = 0,
    yStart = 0;
  for (const cmd of commands) {
    switch (cmd.type) {
      case "M":
        xCurr = cmd.x;
        yCurr = cmd.y;
        xStart = cmd.x;
        yStart = cmd.y;
        break;
      case "L":
        curves.push({
          x0: xCurr,
          y0: yCurr,
          x1: (cmd.x + xCurr) / 2,
          y1: (cmd.y + yCurr) / 2,
          x2: cmd.x,
          y2: cmd.y,
        });
        xCurr = cmd.x;
        yCurr = cmd.y;
        break;
      case "Q":
        curves.push({
          x0: xCurr,
          y0: yCurr,
          x1: cmd.x1,
          y1: cmd.y1,
          x2: cmd.x,
          y2: cmd.y,
        });
        xCurr = cmd.x;
        yCurr = cmd.y;
        break;
      case "Z":
        // close the curve
        curves.push({
          x0: xCurr,
          y0: yCurr,
          x1: (xStart + xCurr) / 2,
          y1: (yStart + yCurr) / 2,
          x2: xStart,
          y2: yStart,
        });
        break;
      case "C":
        // unhandled
        break;
    }
  }
  return curves;
}

/**
 * @param {HTMLCanvasElement} canvas
 * @param {Mat4} transform
 * @returns {() => void} cleanup
 */
function handlePanZoom(canvas, transform) {
  const handlePan = ({ dx, dy }) => {
    const [k] = mat4.getScaling(transform);
    const x = dx / k;
    const y = dy / k;
    mat4.translate(transform, vec3.create(x, y), transform);
  };

  /**
   * @param {WheelEvent} e
   */
  const handleWheel = (e) => {
    e.preventDefault();
    if (e.ctrlKey) {
      const dy = -e.deltaY;
      const ZOOM_SPEED = 0.01;

      const dk = 2 ** (dy * ZOOM_SPEED);

      const scale = mat4.scaling([dk, dk, 1]);

      const rect = canvas.getBoundingClientRect();
      // Map points to [-1, 1] clip space
      const ptX = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      // y-axis in screen space is inverted.
      // It increases as it goes down, but in clip space,
      // it's the opposite.
      const ptY = -(((e.clientY - rect.top) / rect.height) * 2 - 1);

      const tp = mat4.translation([ptX, ptY, 0]);
      const invTp = mat4.inverse(tp);
      const t = mat4.multiply(tp, mat4.multiply(scale, invTp));
      mat4.multiply(t, transform, transform);
      return;
    }
    const SCROLL_SPEED = 0.005;

    const dx = e.deltaX * -SCROLL_SPEED;
    const dy = e.deltaY * SCROLL_SPEED;
    handlePan({ dx, dy });
  };

  /**
   * @type TouchList | null
   */
  let touches = null;

  /**
   * @param {TouchEvent} e
   */
  const handleTouchStart = (e) => {
    e.preventDefault();
    touches = e.touches;
  };

  /**
   * @param {TouchEvent} e
   */
  const handleTouchMove = (e) => {
    e.preventDefault();
    switch (e.touches.length) {
      case 1:
        {
          if (touches.length !== 1) {
            break;
          }
          const touch = touches[0];
          const deltaX = e.touches[0].clientX - touch.clientX;
          const deltaY = e.touches[0].clientY - touch.clientY;
          const PAN_ZPEED = 0.005;
          handlePan({ dx: deltaX * PAN_ZPEED, dy: -deltaY * PAN_ZPEED });
          touches = e.touches;
        }
        break;
      case 2:
        {
          if (touches.length !== 2) {
            break;
          }
          const prevTouch1 = touches[0];
          const prevTouch2 = touches[1];
          const prevP1 = {
            x: prevTouch1.clientX,
            y: prevTouch1.clientY,
          };
          const prevP2 = {
            x: prevTouch2.clientX,
            y: prevTouch2.clientY,
          };
          const prevDist = distance(prevP1, prevP2);
          const touch1 = e.touches[0];
          const touch2 = e.touches[1];
          const p1 = {
            x: touch1.clientX,
            y: touch1.clientY,
          };
          const p2 = {
            x: touch2.clientX,
            y: touch2.clientY,
          };
          const dist = distance(p1, p2);
          const ZOOM_SPEED = 0.01;
          const dy = dist - prevDist;
          const dk = 2 ** (dy * ZOOM_SPEED);
          const mid = midpoint(p1, p2);
          const scale = mat4.scaling([dk, dk, 1]);

          const rect = canvas.getBoundingClientRect();
          const ptX = ((mid.x - rect.left) / rect.width) * 2 - 1;
          const ptY = -(((mid.y - rect.top) / rect.height) * 2 - 1);

          const tp = mat4.translation([ptX, ptY, 0]);
          const invTp = mat4.inverse(tp);
          const t = mat4.multiply(tp, mat4.multiply(scale, invTp));
          mat4.multiply(t, transform, transform);

          touches = e.touches;
        }
        break;
    }
  };

  /**
   * @param {TouchEvent} e
   */
  const handleTouchEnd = (e) => {
    e.preventDefault();
    // could add momentum handling, but nah
    touches = null;
  };
  canvas.addEventListener("wheel", handleWheel);
  canvas.addEventListener("touchstart", handleTouchStart);
  canvas.addEventListener("touchmove", handleTouchMove);
  canvas.addEventListener("touchend", handleTouchEnd);
  canvas.addEventListener("touchcancel", handleTouchEnd);
  return () => {
    canvas.removeEventListener("wheel", handleWheel);
    canvas.removeEventListener("touchstart", handleTouchStart);
    canvas.removeEventListener("touchmove", handleTouchMove);
    canvas.removeEventListener("touchend", handleTouchEnd);
    canvas.removeEventListener("touchcancel", handleTouchEnd);
  };
}

/**
 * Sets elements, starting at spot, dynamically resizing if needed
 * @param {Float32Array<ArrayBufferLike>} arr
 * @param {number[]} elems
 * @param {number} offset
 * @returns {Float32Array<ArrayBufferLike>}
 */
function f32ArraySet(arr, elems, offset) {
  if (arr.length < offset + elems.length) {
    let size = 4;
    while (size < offset + elems.length) {
      size *= 2;
    }
    arr = f32ArrayResize(arr, size);
  }
  arr.set(elems, offset);
  return arr;
}

/**
 * @param {Float32Array<ArrayBufferLike>} arr
 * @param {number} newSize
 * @returns {Float32Array<ArrayBufferLike>}
 */
function f32ArrayResize(arr, newSize) {
  const newArr = new Float32Array(newSize);
  newArr.set(arr, 0);
  return newArr;
}

/**
 * @param {Point} p1
 * @param {Point} p2
 */
function distance(p1, p2) {
  return Math.sqrt((p1.x - p2.x) ** 2 + (p1.y - p2.y) ** 2);
}

/**
 * @param {Point} p1
 * @param {Point} p2
 * @returns {Point}
 */
function midpoint(p1, p2) {
  return {
    x: (p1.x + p2.x) / 2,
    y: (p1.y + p2.y) / 2,
  };
}
