struct VertexInput {
  @location(0) position: vec2f,
}

struct Uniforms {
  transform: mat4x4<f32>,
}

struct Curve {
  p0: vec2f,
  p1: vec2f,
  p2: vec2f,
}

struct GlyphPos {
  proj: mat4x4<f32>,
  // position relative
  // to each other
  pos: mat4x4<f32>,
}

struct GlyphCurve {
  curveIndex: u32,
  curveCount: u32,
}

struct VertexOutput {
  @builtin(position) position: vec4f,
  @location(0) glyphPos: vec2f,
  @location(1) @interpolate(flat) curveIndex: u32,
  @location(2) @interpolate(flat) curveCount: u32,
}

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var<storage, read> curves: array<Curve>;
@group(0) @binding(2) var<storage, read> glyphs: array<GlyphPos>;
@group(0) @binding(3) var<storage, read> glyphCurves: array<GlyphCurve>;

@vertex fn vs(
  @builtin(instance_index) instanceIdx : u32,
  input: VertexInput
) -> VertexOutput {
  var output: VertexOutput;
  let glyph = glyphs[instanceIdx];
  let glyphCurve = glyphCurves[instanceIdx];
  let pos = vec4f(input.position, 0.0, 1.0);
  let glyphPos = glyph.proj * pos;
  output.position = uniforms.transform * glyph.pos * pos;
  output.glyphPos = vec2f(glyphPos.x, glyphPos.y);
  output.curveIndex = glyphCurve.curveIndex;
  output.curveCount = glyphCurve.curveCount;
  return output;
}

fn computeX(x0: f32, x1: f32, x2: f32, t: f32) -> f32 {
  return (1-t)*(1-t)*x0 + 2*t*(1-t)*x1 + t*t*x2;
}

@fragment fn fs(output: VertexOutput) -> @location(0) vec4f {
  let pos = output.glyphPos.xy;

  var winding = 0;

  for (var i = output.curveIndex; i < output.curveIndex + output.curveCount; i++) {
    let curve = curves[i];
    // offset by pos to compute
    // everything relative to the current point
    let p0 = curve.p0 - pos;
    let p1 = curve.p1 - pos;
    let p2 = curve.p2 - pos;
    let x0 = p0.x;
    let y0 = p0.y;
    let x1 = p1.x;
    let y1 = p1.y;
    let x2 = p2.x;
    let y2 = p2.y;

    // Quadratic Bezier solutions
    // see https://github.com/GreenLightning/gpu-font-rendering/blob/master/readme.md
    //
    // Simplified substituted quadratic formula:
    // (b +- sqrt(b^2 - ac)) / a
    // where a = y0 - 2y1 + y2
    //       b = y0 - y1
    //       c = y0
    let a = y0 - 2*y1 + y2;
    let b = y0 - y1;
    let c = y0;

    let real = (b*b - a*c) >= 0;
    if (!real) {
      continue;
    }
    if (abs(a) < 1e-3) {
      // a = 0, linear case,
      // B = -2b, so
      // Bt + c = 0
      // -2bt + c = 0
      // t = c / 2b
      let t = c / (2.0 * b);
      if (t >= 0.0 && t <= 1.0) {
        let xt = computeX(x0, x1, x2, t);
        if (xt > 0.0) {
          if (b > 0.0) {
            winding += 1; 
          } else {
            winding -= 1;
          }
        }
      }
      continue;
    }
    // d/dt of Cy(t0) = -2 * sqrt(b^2 - ac)
    //   which is always <= 0
    // d/dt of Cy(t1) =  2 * sqrt(b^2 - ac)
    //   which is always >= 0
    //
    // By construction, the filled area is always to the right of the
    // curve. So if the curve goes up (derivative is >=0), the left-to-right
    // ray intersects the curve at an entrance. Otherwise, the ray
    // intersects the curve at an exit.
    // The above shows that d/dt >= 0 iff t1, and d/dt <= 0 iff t0.
    // So t1 is always an entrance, and t0 is always an exit.
    let t0 = (b - sqrt(b*b - a*c)) / a;
    let t1 = (b + sqrt(b*b - a*c)) / a;

    if (t0 <= 1 && t0 >= 0) {
      let xt0 = computeX(x0, x1, x2, t0);
      // Comparing > 0, since we centered
      // all of the curve points w.r.t. pos
      if (xt0 > 0.0) {
        winding += 1;
      }
    }
    if (t1 <= 1 && t1 >= 0) {
      let xt1 = computeX(x0, x1, x2, t1);
      if (xt1 > 0.0) {
        winding -= 1;
      }
    }
  }

  if (winding == 0) {
    discard;
  }
  return vec4f(1.0, 1.0, 1.0, 1.0);
}

