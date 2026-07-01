import { jsx as _jsx } from "react/jsx-runtime";
import * as React from 'react';
import * as THREE from 'three';
import { useHeroAnimationFrame, useHeroAssetGate } from '@crazygl/core';
function col(hex) {
    return new THREE.Color(hex);
}
// Module-level scratch colors reused inside the rAF loop so we don't churn
// new THREE.Color objects every frame (was 3 allocs/frame → GC pressure).
const _scratchCol1 = new THREE.Color();
const _scratchCol2 = new THREE.Color();
const _scratchCol3 = new THREE.Color();
function isVideoUrl(url) {
    return /\.(mp4|webm|mov|ogv|ogg|m4v)(\?|#|$)/i.test(url || '');
}
// World-space stage extents reused everywhere.
const FLOOR_Y = -2.0; // floor plane height
const BEAM_TOP_Y = 4.2; // spotlight cones originate above the frame
const BEAM_BOT_Y = FLOOR_Y; // and terminate at the floor
const MAX_SPOTS = 5;
const MAX_MOTES = 1400;
/* ── Volumetric spotlight-cone shader ───────────────────────────────────
   Ray-marches up to MAX_SPOTS swept cones inside one bounding box and
   accumulates emission with Beer-Lambert transmittance. Each cone's axis
   crossing the floor is u_coneBaseXZ[i]; its apex sits at u_apex[i] (high,
   off to the side, like a rigged stage lamp). Sweep is applied on the JS
   side by moving u_coneBaseXZ each frame.

   Coordinate spaces in this shader:
     vWorldPos — world-space position of the back face of the volume box
                 (the far exit point of the camera ray).
     ro, rd    — camera origin + normalised ray (world space).
     coneLocal — sample point measured against a cone's apex→base axis;
                 perpendicular distance from that axis drives the radial
                 Gaussian. y is world y.
   Reference: Beer-Lambert volumetric integral (Quílez, "Raymarching
   volumes"). No backticks inside this template-literal shader string. */
const BEAM_VERT = /* glsl */ `
varying vec3 vWorldPos;
void main() {
	vec4 wp = modelMatrix * vec4(position, 1.0);
	vWorldPos = wp.xyz;
	gl_Position = projectionMatrix * viewMatrix * wp;
}`;
/* Fullscreen composite shader — used to upsample the half-res volumetric
   render target back onto the main framebuffer with additive blending. */
const COMPOSITE_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
	vUv = uv;
	gl_Position = vec4(position.xy, 0.0, 1.0);
}`;
const COMPOSITE_FRAG = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform sampler2D u_tex;
void main() {
	// Bilinear filtering happens in hardware (LinearFilter). The half-res
	// volumetric content is soft, so the upsample is invisible.
	gl_FragColor = texture2D(u_tex, vUv);
}`;
const BEAM_FRAG = /* glsl */ `
precision highp float;

// Coordinate spaces:
//   vWorldPos    — world hit point on the back face of the volume box.
//   ro, rd       — camera origin + normalised world-space ray.
//   p            — a sample point along the ray (world space).
//   axis i       — line from u_apex[i] (top) to u_coneBase[i] (floor).
// Reference: Beer-Lambert volumetric integral (Quilez).

varying vec3 vWorldPos;
uniform vec3  u_cameraPos;
uniform float u_time;
uniform int   u_count;
uniform float u_intensity;
uniform float u_width;        // cone half-width near the base, world units
uniform float u_fog;          // dust noise scale into the density
uniform float u_reveal;       // 0..1 reveal ramp
uniform vec3  u_apex[5];      // cone apex (top) world positions
uniform vec3  u_base[5];      // cone axis floor crossing world positions
uniform vec3  u_color[5];     // per-cone color
uniform vec3  u_volMin;       // bounding box min (world)
uniform vec3  u_volMax;       // bounding box max (world)

// Non-fract(sin) hash + value noise for the dust modulation in the beam.
float hash21(vec2 p) {
	p = fract(p * vec2(123.34, 456.21));
	p += dot(p, p + 45.32);
	return fract(p.x * p.y);
}
float vNoise(vec2 p) {
	vec2 i = floor(p), f = fract(p);
	vec2 u = f * f * (3.0 - 2.0 * f);
	return mix(mix(hash21(i),           hash21(i + vec2(1, 0)), u.x),
	           mix(hash21(i + vec2(0, 1)), hash21(i + vec2(1, 1)), u.x), u.y);
}
float fbm(vec2 p) {
	// 2 octaves is enough for dust modulation inside the cone — going from
	// 4 to 2 halves the noise cost across every march sample.
	float v = 0.0, a = 0.5;
	for (int i = 0; i < 2; i++) { v += a * vNoise(p); p *= 2.07; a *= 0.5; }
	return v;
}

// Perpendicular distance from sample p to the apex->base axis, plus a
// normalised 0..1 position along the axis (0 = apex, 1 = base). Returns
// vec2(perpDist, tAlong).
vec2 axisDist(vec3 p, vec3 apex, vec3 base) {
	vec3 ab = base - apex;
	float len2 = max(dot(ab, ab), 1e-4);
	float t = clamp(dot(p - apex, ab) / len2, 0.0, 1.0);
	vec3 proj = apex + ab * t;
	return vec2(length(p - proj), t);
}

// Accumulated density contribution of all active cones at world point p.
// Each cone widens from apex to base (stage-lamp shape). Output is a
// premultiplied colour-weighted density so colours blend per cone.
void sampleCones(vec3 p, out float sigma, out vec3 emit) {
	sigma = 0.0;
	emit = vec3(0.0);
	// Drifting dust noise — shared across cones so the air feels unified.
	float n1 = fbm(vec2(p.x * 1.4 + 9.0, p.y * 1.1 - u_time * 0.08));
	float n2 = fbm(vec2(p.z * 1.7 - 4.0, p.y * 0.9 - u_time * 0.05));
	float dust = mix(0.5, 1.5, smoothstep(0.25, 0.78, n1 * 0.6 + n2 * 0.6));
	for (int i = 0; i < 5; i++) {
		if (i >= u_count) break;
		vec2 ad = axisDist(p, u_apex[i], u_base[i]);
		// Half-width grows from a tight throat at the apex to u_width near
		// the floor — the classic theatrical cone.
		float halfW = mix(u_width * 0.18, u_width, ad.y);
		float r = ad.x / max(halfW, 1e-3);
		float core = exp(-pow(r, 2.0) * 1.5);
		// Vertical envelope: fade near apex + just past floor so the cone
		// doesn't terminate in a hard cap.
		float yFade = smoothstep(0.02, 0.16, ad.y) * smoothstep(1.04, 0.86, ad.y);
		float s = core * yFade * dust * u_fog;
		sigma += s;
		emit += u_color[i] * s;
	}
}

void main() {
	vec3 ro = u_cameraPos;
	vec3 rd = normalize(vWorldPos - ro);

	// Intersect the camera ray with the volume AABB to bound the march.
	vec3 t0 = (u_volMin - ro) / rd;
	vec3 t1 = (u_volMax - ro) / rd;
	vec3 tmin = min(t0, t1);
	vec3 tmax = max(t0, t1);
	float tNear = max(max(tmin.x, tmin.y), tmin.z);
	float tFar  = min(min(tmax.x, tmax.y), tmax.z);
	tNear = max(tNear, 0.0);
	tFar  = min(tFar, distance(ro, vWorldPos));
	if (tFar <= tNear) discard;

	const int STEPS = 24;
	float span = tFar - tNear;
	float step = span / float(STEPS);
	// Stochastic jitter to break ray-march banding.
	float jitter = hash21(gl_FragCoord.xy + vec2(u_time * 11.0, 3.0));
	float t = tNear + step * jitter;

	float transmittance = 1.0;
	vec3 acc = vec3(0.0);

	for (int i = 0; i < 24; i++) {
		if (i >= STEPS) break;
		vec3 p = ro + rd * t;
		float sigma;
		vec3 emit;
		sampleCones(p, sigma, emit);
		if (sigma > 0.0) {
			// Emission per step. The 0.55 keeps the integrated beam from
			// blowing out to white where cones overlap near the screen.
			acc += emit * u_intensity * 0.55 * transmittance * step;
			transmittance *= exp(-sigma * step * 0.5);
			if (transmittance < 0.004) break;
		}
		t += step;
	}

	acc *= u_reveal;
	// Reinhard-ish soft shoulder so overlapping cones roll off instead of
	// clipping to a flat white core over the screen.
	acc = acc / (acc + vec3(0.85));
	acc = pow(max(acc, 0.0), vec3(0.92));
	float a = clamp(max(max(acc.r, acc.g), acc.b), 0.0, 1.0);
	gl_FragColor = vec4(acc, a);
}`;
/* ── Soft glow plane (additive radial halo behind the screen) ── */
const GLOW_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
	vUv = uv;
	gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
const GLOW_FRAG = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform vec3  u_color;
uniform float u_intensity;
void main() {
	// Radial falloff centred on the plane. Soft elliptical bloom.
	vec2 p = (vUv - 0.5) * 2.0;
	float r = length(p * vec2(1.0, 1.15));
	float core = exp(-pow(r / 0.62, 2.0)) * 0.9;
	float halo = exp(-pow(r / 1.05, 2.0)) * 0.35;
	float a = (core + halo) * u_intensity;
	gl_FragColor = vec4(u_color * (core + halo), a);
}`;
/* ── Floor shader: base tone + radial vignette + additive pool under the
   screen, tinted by the accent colour. ── */
const FLOOR_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
	vUv = uv;
	gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
const FLOOR_FRAG = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform vec3  u_floor;
uniform vec3  u_pool;
uniform float u_poolIntensity;
uniform vec2  u_poolUV;     // pool centre in floor-UV space (0..1)
void main() {
	vec2 pc = (vUv - 0.5) * 2.0;
	float rc = length(pc);
	vec3 c = u_floor * (1.0 - 0.55 * smoothstep(0.2, 1.15, rc));
	vec2 pp = (vUv - u_poolUV) * 2.0;
	float rp = length(pp * vec2(1.0, 1.4));
	float pool = exp(-pow(rp / 0.30, 2.0)) * u_poolIntensity;
	float glow = exp(-pow(rp / 0.70, 2.0)) * 0.30 * u_poolIntensity;
	c += u_pool * (pool + glow);
	gl_FragColor = vec4(c, 1.0);
}`;
/* ── Dust mote points: bright spot + halo, near-plane alpha fade ── */
const MOTE_VERT = /* glsl */ `
attribute float aSeed;
uniform float u_time;
uniform float u_dpr;
uniform float u_topY;
uniform float u_botY;
uniform float u_reveal;
varying float vAlpha;
varying float vSeed;
void main() {
	vSeed = aSeed;
	vec3 p = position;
	float speed = 0.06 + 0.07 * fract(aSeed * 7.13);
	float yRange = u_topY - u_botY;
	float y = mod(p.y + u_time * speed, yRange) + u_botY;
	// Gentle swirl so motes don't fall in straight columns.
	float sw = 0.10 * sin(u_time * 0.4 + aSeed * 23.0);
	p.x += sw;
	p.z += sw * 0.7;
	p.y = y;

	vec4 mv = modelViewMatrix * vec4(p, 1.0);
	gl_Position = projectionMatrix * mv;
	float depth = -mv.z;
	// Mandatory near-plane alpha fade — never freeze a particle against the
	// camera. Fade out below z=0.6, fully gone by z=0.15.
	float nearFade = smoothstep(0.15, 0.9, depth);
	// Far fade so distant motes don't speckle the back wall.
	float farFade = 1.0 - smoothstep(11.0, 16.0, depth);
	vAlpha = nearFade * farFade * u_reveal;
	gl_PointSize = (2.2 + 4.0 * fract(aSeed * 3.71)) * u_dpr * (3.2 / max(depth, 0.2));
}`;
const MOTE_FRAG = /* glsl */ `
precision highp float;
varying float vAlpha;
varying float vSeed;
uniform vec3 u_color;
void main() {
	vec2 q = gl_PointCoord - 0.5;
	float r = length(q);
	if (r > 0.5) discard;
	float core = exp(-pow(r / 0.16, 2.0));
	float halo = exp(-pow(r / 0.42, 2.0)) * 0.30;
	float tw = 0.6 + 0.4 * sin(vSeed * 31.0);
	float a = (core + halo) * tw * vAlpha;
	gl_FragColor = vec4(u_color, a);
}`;
export default function MovieSceneStage(props) {
    const { rootRef, size, input, inputMode, reducedMotion, screenMedia, screenScale, screenX, screenY, screenTilt, screenEmissive, spotCount, spotColor, spotColor2, spotIntensity, spotWidth, sweepSpeed, particleDensity, floorReflection, accentColor, cameraDrift, parallaxStrength, revealDuration, bgTone, floorTone, } = props;
    const canvasRef = React.useRef(null);
    const [ready, setReady] = React.useState(false);
    // Hold the hero "not ready" until the screen media (video or screenshot)
    // has settled on success, error, or the no-media early return.
    const [assetReady, setAssetReady] = React.useState(false);
    useHeroAssetGate(assetReady);
    const st = React.useRef({
        renderer: null,
        scene: null,
        camera: null,
        // Backdrop gradient plane (so the canvas itself has the stage tone).
        bgMat: null,
        bgMesh: null,
        // Floating screen group: holds X/Y offset + tilt + reveal scale.
        screenGroup: null,
        screenMesh: null,
        screenMat: null,
        reflectMesh: null,
        reflectMat: null,
        glowMesh: null,
        glowMat: null,
        screenAspect: 16 / 9,
        // Media pipeline.
        mediaKey: '',
        mediaTexture: null,
        mediaVideo: null,
        // Volumetric cones — rendered into a HALF-resolution offscreen target
        // then composited back via a fullscreen additive quad. This is by far
        // the biggest perf win: 4× fewer fragments for the heaviest shader.
        beamMat: null,
        beamMesh: null,
        beamScene: null, // dedicated scene containing just the beam box
        beamCamera: null, // shares transform with main camera each frame
        beamRT: null, // WebGLRenderTarget at half canvas resolution
        beamRTw: 0, // current RT pixel width
        beamRTh: 0, // current RT pixel height
        compositeScene: null, // ortho scene with a fullscreen quad
        compositeCamera: null,
        compositeMat: null,
        frameCount: 0, // used to gate the volumetric pass to ~30fps
        // Per-cone authoring data (base X in world, sweep amp + phase).
        coneData: [],
        // Floor.
        floorMat: null,
        // Motes.
        moteGeom: null,
        moteMat: null,
        motePoints: null,
        // Reveal clock.
        revealStartMs: 0,
        // Eased camera state.
        camYaw: 0,
        camPitch: 0,
        camDolly: 0,
    });
    // Rebuild the per-cone authoring layout when spotCount changes. Spreads
    // cones across the stage width, alternates the two colours, gives each a
    // sweep amplitude + phase so they don't move in lockstep.
    const buildConeData = React.useCallback((count) => {
        const n = Math.max(1, Math.min(MAX_SPOTS, Math.round(count)));
        const data = [];
        for (let i = 0; i < n; i++) {
            // Spread base crossings across [-2.4, 2.4] on the floor.
            const f = n === 1 ? 0.5 : i / (n - 1);
            const baseX = -2.4 + f * 4.8;
            // Apex rigged above + slightly toward stage centre, offset in Z so
            // cones rake across the screen rather than straight down.
            const apexX = baseX * 0.45;
            const apexZ = (i % 2 === 0 ? 1.0 : -1.0) * (1.4 + (i % 3) * 0.4);
            data.push({
                baseX,
                baseZ: (i % 2 === 0 ? -0.4 : 0.4),
                apexX,
                apexZ,
                amp: (i % 2 === 0 ? 1.0 : -1.0) * (0.9 + (i % 3) * 0.35),
                phase: i * 0.8,
                colorKind: i % 2, // 0 → spotColor, 1 → spotColor2
            });
        }
        return data;
    }, []);
    /* ── Init (one-shot) ─────────────────────────────────────────────── */
    React.useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas)
            return;
        const renderer = new THREE.WebGLRenderer({
            canvas,
            antialias: true,
            alpha: true,
            premultipliedAlpha: false,
            powerPreference: 'high-performance',
        });
        // Main canvas DPR stays at 1.5 for sharp screen / text edges. The
        // volumetric pass uses its OWN render target at half resolution (and DPR
        // clamped to 1.0), which is where the real fragment-cost savings live.
        renderer.setPixelRatio(Math.min((typeof window !== 'undefined' ? window.devicePixelRatio : 1) || 1, 1.5));
        renderer.autoClear = true;
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.05;
        renderer.setClearColor(0x000000, 0);
        st.current.renderer = renderer;
        const scene = new THREE.Scene();
        scene.background = null;
        st.current.scene = scene;
        const camera = new THREE.PerspectiveCamera(34, 16 / 9, 0.05, 60);
        camera.position.set(0, 0.2, 7.2);
        camera.lookAt(0, 0, 0);
        st.current.camera = camera;
        // ── Backdrop gradient plane (vertical tone + soft vignette) ──
        const bgGeom = new THREE.PlaneGeometry(80, 48);
        const bgMat = new THREE.ShaderMaterial({
            uniforms: {
                u_top: { value: col(bgTone) },
                u_bot: { value: col(floorTone) },
            },
            vertexShader: 'varying vec2 vUv;void main(){vUv=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}',
            // Plain concatenated string — no backticks. Vertical tone with a
            // soft radial darkening at the corners for cinematic falloff.
            fragmentShader: 'precision highp float;varying vec2 vUv;uniform vec3 u_top;uniform vec3 u_bot;' +
                'void main(){' +
                'float t=clamp(vUv.y,0.0,1.0);' +
                'vec3 c=mix(u_bot,u_top,smoothstep(0.0,1.0,t));' +
                'vec2 d=vUv-0.5;' +
                'float v=1.0-smoothstep(0.35,0.95,length(d)*1.25);' +
                'c*=mix(0.6,1.0,v);' +
                'gl_FragColor=vec4(c,1.0);}',
            depthWrite: false,
            depthTest: false,
            side: THREE.DoubleSide,
        });
        const bgMesh = new THREE.Mesh(bgGeom, bgMat);
        bgMesh.position.set(0, 0, -18);
        bgMesh.renderOrder = -1000;
        scene.add(bgMesh);
        st.current.bgMat = bgMat;
        st.current.bgMesh = bgMesh;
        // ── Floor ──
        const floorGeom = new THREE.PlaneGeometry(40, 40);
        const floorMat = new THREE.ShaderMaterial({
            uniforms: {
                u_floor: { value: col(floorTone) },
                u_pool: { value: col(accentColor) },
                u_poolIntensity: { value: 0.7 },
                u_poolUV: { value: new THREE.Vector2(0.5, 0.5) },
            },
            vertexShader: FLOOR_VERT,
            fragmentShader: FLOOR_FRAG,
            depthWrite: true,
            depthTest: true,
        });
        const floor = new THREE.Mesh(floorGeom, floorMat);
        floor.rotation.x = -Math.PI / 2;
        floor.position.y = FLOOR_Y;
        floor.renderOrder = -10;
        scene.add(floor);
        st.current.floorMat = floorMat;
        // ── Screen group ──
        const screenGroup = new THREE.Group();
        screenGroup.position.set(screenX, screenY, 0);
        scene.add(screenGroup);
        st.current.screenGroup = screenGroup;
        // Soft glow behind the screen (flat additive plane).
        const glowGeom = new THREE.PlaneGeometry(7, 5);
        const glowMat = new THREE.ShaderMaterial({
            uniforms: {
                u_color: { value: col(accentColor) },
                u_intensity: { value: 0.0 }, // ramped by reveal
            },
            vertexShader: GLOW_VERT,
            fragmentShader: GLOW_FRAG,
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            depthTest: false,
        });
        const glow = new THREE.Mesh(glowGeom, glowMat);
        glow.position.set(0, 0, -0.6);
        glow.renderOrder = -5;
        screenGroup.add(glow);
        st.current.glowMat = glowMat;
        st.current.glowMesh = glow;
        // Screen plane — MeshBasicMaterial so the screenshot colours come
        // through unaltered; toneMapped:false keeps it punchy in the dark.
        const screenGeomInit = new THREE.PlaneGeometry(1, 1);
        const screenMat = new THREE.MeshBasicMaterial({
            color: 0x0b0d16,
            toneMapped: false,
            transparent: false,
        });
        const screenMesh = new THREE.Mesh(screenGeomInit, screenMat);
        screenMesh.renderOrder = 0;
        screenGroup.add(screenMesh);
        st.current.screenMesh = screenMesh;
        st.current.screenMat = screenMat;
        // Reflection plane — mirrored copy below the screen base. Uses a
        // custom material so we can apply a vertical alpha fade and dim it.
        const reflectMat = new THREE.MeshBasicMaterial({
            color: 0xffffff,
            toneMapped: false,
            transparent: true,
            opacity: 1.0,
            depthWrite: false,
            side: THREE.FrontSide,
        });
        // Inject a vertical alpha fade into the basic material so the
        // reflection dissolves with distance from the screen base.
        reflectMat.onBeforeCompile = (shader) => {
            shader.uniforms.u_reflStrength = { value: 0.45 };
            shader.vertexShader = 'varying vec2 vReflUv;\n' + shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\n vReflUv = uv;');
            shader.fragmentShader = shader.fragmentShader
                .replace('#include <common>', '#include <common>\nvarying vec2 vReflUv;\nuniform float u_reflStrength;')
                .replace('#include <dithering_fragment>', '#include <dithering_fragment>\n'
                + '// Reflection fades from the screen base (v=1, top of this\n'
                + '// mirrored plane) downward to nothing. Squared for a soft\n'
                + '// gradient.\n'
                + 'float fade = pow(clamp(vReflUv.y, 0.0, 1.0), 1.6);\n'
                + 'gl_FragColor.a *= fade * u_reflStrength;');
            reflectMat.userData.shader = shader;
        };
        const reflectMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), reflectMat);
        reflectMesh.renderOrder = -1;
        screenGroup.add(reflectMesh);
        st.current.reflectMesh = reflectMesh;
        st.current.reflectMat = reflectMat;
        // ── Volumetric cones (one bounding box covers the whole rig) ──
        const coneData = buildConeData(spotCount);
        st.current.coneData = coneData;
        const apexArr = [];
        const baseArr = [];
        const colArr = [];
        for (let i = 0; i < MAX_SPOTS; i++) {
            apexArr.push(new THREE.Vector3(0, BEAM_TOP_Y, 0));
            baseArr.push(new THREE.Vector3(0, BEAM_BOT_Y, 0));
            colArr.push(col(spotColor));
        }
        const volMin = new THREE.Vector3(-4.2, BEAM_BOT_Y - 0.2, -3.0);
        const volMax = new THREE.Vector3(4.2, BEAM_TOP_Y + 0.2, 3.0);
        const beamGeom = new THREE.BoxGeometry(volMax.x - volMin.x, volMax.y - volMin.y, volMax.z - volMin.z);
        const beamMat = new THREE.ShaderMaterial({
            uniforms: {
                u_cameraPos: { value: new THREE.Vector3() },
                u_time: { value: 0 },
                u_count: { value: coneData.length },
                u_intensity: { value: spotIntensity },
                u_width: { value: spotWidth },
                u_fog: { value: 1.0 },
                u_reveal: { value: 0 },
                u_apex: { value: apexArr },
                u_base: { value: baseArr },
                u_color: { value: colArr },
                u_volMin: { value: volMin },
                u_volMax: { value: volMax },
            },
            vertexShader: BEAM_VERT,
            fragmentShader: BEAM_FRAG,
            transparent: true,
            // Inside the offscreen target we want straight emission (no blend
            // against an empty background) so the composite pass adds it cleanly.
            blending: THREE.NoBlending,
            depthWrite: false,
            depthTest: false,
            side: THREE.BackSide,
        });
        const beamMesh = new THREE.Mesh(beamGeom, beamMat);
        beamMesh.position.set((volMin.x + volMax.x) / 2, (volMin.y + volMax.y) / 2, (volMin.z + volMax.z) / 2);
        st.current.beamMat = beamMat;
        st.current.beamMesh = beamMesh;
        // Dedicated scene for the volumetric pass — only the beam box lives
        // here, so render() touches nothing else. The camera is a clone whose
        // transform is synced each frame; we keep it separate to avoid any
        // matrix churn on the main scene's camera.
        const beamScene = new THREE.Scene();
        beamScene.background = null;
        beamScene.add(beamMesh);
        const beamCamera = camera.clone();
        st.current.beamScene = beamScene;
        st.current.beamCamera = beamCamera;
        // Half-res render target. minFilter/magFilter Linear gives a free
        // bilinear upsample on the composite pass — invisible artefacts on
        // soft volumetric content.
        const beamRT = new THREE.WebGLRenderTarget(2, 2, {
            minFilter: THREE.LinearFilter,
            magFilter: THREE.LinearFilter,
            format: THREE.RGBAFormat,
            depthBuffer: false,
            stencilBuffer: false,
        });
        st.current.beamRT = beamRT;
        // Composite scene: a fullscreen NDC quad that samples the RT and is
        // drawn additively over the main scene.
        const compositeScene = new THREE.Scene();
        const compositeCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
        const compositeMat = new THREE.ShaderMaterial({
            uniforms: { u_tex: { value: beamRT.texture } },
            vertexShader: COMPOSITE_VERT,
            fragmentShader: COMPOSITE_FRAG,
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            depthTest: false,
        });
        const compositeQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), compositeMat);
        compositeScene.add(compositeQuad);
        st.current.compositeScene = compositeScene;
        st.current.compositeCamera = compositeCamera;
        st.current.compositeMat = compositeMat;
        // ── Dust motes ──
        const positions = new Float32Array(MAX_MOTES * 3);
        const seeds = new Float32Array(MAX_MOTES);
        // Deterministic-ish scatter (Math.random fine here — runs only at
        // mount in the browser, never SSR / module scope).
        for (let i = 0; i < MAX_MOTES; i++) {
            positions[i * 3] = (Math.random() * 2 - 1) * 4.0;
            positions[i * 3 + 1] = Math.random() * (BEAM_TOP_Y - BEAM_BOT_Y);
            positions[i * 3 + 2] = (Math.random() * 2 - 1) * 2.6;
            seeds[i] = Math.random();
        }
        const moteGeom = new THREE.BufferGeometry();
        moteGeom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        moteGeom.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
        const moteMat = new THREE.ShaderMaterial({
            uniforms: {
                u_time: { value: 0 },
                u_dpr: { value: renderer.getPixelRatio() },
                u_topY: { value: BEAM_TOP_Y },
                u_botY: { value: BEAM_BOT_Y },
                u_reveal: { value: 0 },
                u_color: { value: col(spotColor) },
            },
            vertexShader: MOTE_VERT,
            fragmentShader: MOTE_FRAG,
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
        });
        const points = new THREE.Points(moteGeom, moteMat);
        points.renderOrder = 4;
        const moteN = Math.round((particleDensity / 2.0) * MAX_MOTES);
        moteGeom.setDrawRange(0, Math.max(0, Math.min(MAX_MOTES, moteN)));
        scene.add(points);
        st.current.moteGeom = moteGeom;
        st.current.moteMat = moteMat;
        st.current.motePoints = points;
        st.current.revealStartMs = (typeof performance !== 'undefined' ? performance.now() : Date.now());
        setReady(true);
        return () => {
            const s = st.current;
            if (s.mediaVideo) {
                try {
                    s.mediaVideo.pause();
                    s.mediaVideo.removeAttribute('src');
                    s.mediaVideo.load();
                }
                catch (_) { /* noop */ }
                s.mediaVideo = null;
            }
            if (s.mediaTexture) {
                try {
                    s.mediaTexture.dispose?.();
                }
                catch (_) { /* noop */ }
                s.mediaTexture = null;
            }
            if (s.scene) {
                s.scene.traverse((obj) => {
                    if (obj.geometry)
                        obj.geometry.dispose?.();
                    if (obj.material) {
                        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
                        for (const m of mats)
                            m.dispose?.();
                    }
                });
            }
            if (s.beamRT) {
                try {
                    s.beamRT.dispose?.();
                }
                catch (_) { /* noop */ }
                s.beamRT = null;
            }
            if (s.compositeScene) {
                s.compositeScene.traverse((obj) => {
                    if (obj.geometry)
                        obj.geometry.dispose?.();
                    if (obj.material)
                        obj.material.dispose?.();
                });
                s.compositeScene = null;
            }
            if (s.beamScene) {
                // beamMesh's geom + mat are already disposed via main scene
                // traversal above if they're shared — but they live here, so
                // dispose explicitly.
                s.beamScene.traverse((obj) => {
                    if (obj.geometry)
                        obj.geometry.dispose?.();
                    if (obj.material)
                        obj.material.dispose?.();
                });
                s.beamScene = null;
            }
            if (s.renderer) {
                try {
                    s.renderer.dispose();
                }
                catch (_) { /* noop */ }
            }
            s.renderer = null;
            s.scene = null;
            s.camera = null;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    /* ── Resize the screen + reflection planes for a given texture aspect ── */
    const applyScreenAspect = React.useCallback(() => {
        const s = st.current;
        if (!s.screenMesh || !s.reflectMesh)
            return;
        const aspect = s.screenAspect || 16 / 9;
        // Base height 3.2 world units at scale 1 — fills ~62% of the canvas
        // vertically at FOV 34°, camera Z 7.2. Width = height × aspect.
        const H = 3.2 * Math.max(0.1, screenScale);
        const W = H * aspect;
        if (s.screenGeom) {
            try {
                s.screenGeom.dispose?.();
            }
            catch (_) { }
        }
        const g = new THREE.PlaneGeometry(W, H);
        s.screenGeom = g;
        s.screenMesh.geometry = g;
        // Reflection: same width, mirrored below. The screen base sits at
        // local y = -H/2 relative to the group. The reflection plane top
        // must meet that base. We place a plane of height H whose centre is
        // at y = -H/2 - H/2 - gap = -(H + gap) and flip it vertically by
        // scaling y = -1 so the image mirrors, with the bright (near) edge at
        // the top.
        if (s.reflectGeom) {
            try {
                s.reflectGeom.dispose?.();
            }
            catch (_) { }
        }
        const rg = new THREE.PlaneGeometry(W, H);
        s.reflectGeom = rg;
        s.reflectMesh.geometry = rg;
        const gap = 0.04;
        s.reflectMesh.position.set(0, -(H + gap), 0);
        s.reflectMesh.scale.set(1, -1, 1); // flip vertically → mirror image
        // Glow plane scales with the screen so the halo always frames it.
        if (s.glowMesh) {
            s.glowMesh.scale.set(W / 7 * 1.5, H / 5 * 1.6, 1);
        }
    }, [screenScale]);
    /* ── Media load (image OR video) ─────────────────────────────────── */
    React.useEffect(() => {
        if (!ready)
            return;
        const s = st.current;
        let cancelled = false;
        const teardownPrior = () => {
            if (s.mediaVideo) {
                try {
                    s.mediaVideo.pause();
                    s.mediaVideo.removeAttribute('src');
                    s.mediaVideo.load();
                }
                catch (_) { /* noop */ }
                s.mediaVideo = null;
            }
            if (s.mediaTexture) {
                try {
                    s.mediaTexture.dispose?.();
                }
                catch (_) { /* noop */ }
                s.mediaTexture = null;
            }
            if (s.screenMat) {
                s.screenMat.map = null;
                s.screenMat.color.setHex(0x0b0d16);
                s.screenMat.needsUpdate = true;
            }
            if (s.reflectMat) {
                s.reflectMat.map = null;
                s.reflectMat.needsUpdate = true;
            }
        };
        if (!screenMedia) {
            teardownPrior();
            s.mediaKey = '';
            applyScreenAspect();
            setAssetReady(true);
            return () => { cancelled = true; };
        }
        if (s.mediaKey === screenMedia) {
            // Same media already loaded in a prior run; nothing to wait on.
            setAssetReady(true);
            return () => { cancelled = true; };
        }
        s.mediaKey = screenMedia;
        teardownPrior();
        const applyTexture = (tex, w, h) => {
            if (cancelled)
                return;
            tex.colorSpace = THREE.SRGBColorSpace;
            tex.minFilter = THREE.LinearFilter;
            tex.magFilter = THREE.LinearFilter;
            tex.generateMipmaps = false;
            tex.anisotropy = s.renderer?.capabilities?.getMaxAnisotropy?.() || 1;
            tex.needsUpdate = true;
            s.mediaTexture = tex;
            s.screenAspect = Math.max(0.25, w / Math.max(1, h));
            if (s.screenMat) {
                s.screenMat.map = tex;
                s.screenMat.color.setHex(0xffffff);
                s.screenMat.needsUpdate = true;
            }
            if (s.reflectMat) {
                s.reflectMat.map = tex;
                s.reflectMat.needsUpdate = true;
            }
            applyScreenAspect();
        };
        if (isVideoUrl(screenMedia)) {
            const v = document.createElement('video');
            v.crossOrigin = 'anonymous';
            v.muted = true;
            v.autoplay = true;
            v.loop = true;
            v.playsInline = true;
            v.playsInline = true;
            v.preload = 'auto';
            v.src = screenMedia;
            s.mediaVideo = v;
            const onMeta = () => {
                if (cancelled)
                    return;
                const w = v.videoWidth || 1920;
                const h = v.videoHeight || 1080;
                const tex = new THREE.VideoTexture(v);
                applyTexture(tex, w, h);
                setAssetReady(true);
                const p = v.play();
                if (p && typeof p.catch === 'function')
                    p.catch(() => { });
            };
            v.addEventListener('loadedmetadata', onMeta, { once: true });
            v.addEventListener('error', () => {
                if (cancelled)
                    return;
                console.warn('[floating-movie-scene] video failed to load:', screenMedia);
                setAssetReady(true);
            });
            return () => {
                cancelled = true;
                v.removeEventListener('loadedmetadata', onMeta);
                try {
                    v.pause();
                    v.removeAttribute('src');
                    v.load();
                }
                catch (_) { /* noop */ }
            };
        }
        const loader = new THREE.TextureLoader();
        loader.setCrossOrigin?.('anonymous');
        loader.load(screenMedia, (tex) => {
            const img = tex.image;
            const w = (img?.naturalWidth || img?.width || 1600) | 0;
            const h = (img?.naturalHeight || img?.height || 900) | 0;
            applyTexture(tex, w, h);
            setAssetReady(true);
        }, undefined, (err) => {
            if (cancelled)
                return;
            console.warn('[floating-movie-scene] image failed to load:', screenMedia, err);
            setAssetReady(true);
        });
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [screenMedia, ready]);
    /* ── Rebuild screen geometry on scale change ── */
    React.useEffect(() => {
        if (!ready)
            return;
        applyScreenAspect();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ready, screenScale]);
    /* ── Rebuild cone layout on spotCount change ── */
    React.useEffect(() => {
        if (!ready)
            return;
        const s = st.current;
        s.coneData = buildConeData(spotCount);
        if (s.beamMat)
            s.beamMat.uniforms.u_count.value = s.coneData.length;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ready, spotCount]);
    /* ── Mote count via DrawRange (no realloc) ── */
    React.useEffect(() => {
        if (!ready)
            return;
        const s = st.current;
        if (!s.moteGeom)
            return;
        const n = Math.round((particleDensity / 2.0) * MAX_MOTES);
        s.moteGeom.setDrawRange(0, Math.max(0, Math.min(MAX_MOTES, n)));
    }, [ready, particleDensity]);
    /* ── Slider-driven uniform / material sync (mutate in place) ── */
    React.useEffect(() => {
        if (!ready)
            return;
        const s = st.current;
        if (s.screenGroup) {
            s.screenGroup.position.x = screenX;
            s.screenGroup.position.y = screenY;
            s.screenGroup.rotation.x = (screenTilt * Math.PI) / 180;
        }
        if (s.beamMat) {
            s.beamMat.uniforms.u_intensity.value = spotIntensity;
            s.beamMat.uniforms.u_width.value = spotWidth;
        }
        if (s.floorMat) {
            s.floorMat.uniforms.u_floor.value = col(floorTone);
            s.floorMat.uniforms.u_pool.value = col(accentColor);
        }
        if (s.glowMat)
            s.glowMat.uniforms.u_color.value = col(accentColor);
        if (s.bgMat) {
            s.bgMat.uniforms.u_top.value = col(bgTone);
            s.bgMat.uniforms.u_bot.value = col(floorTone);
        }
        if (s.reflectMat) {
            const sh = s.reflectMat.userData?.shader;
            if (sh)
                sh.uniforms.u_reflStrength.value = floorReflection;
        }
        if (s.screenMat && s.mediaTexture) {
            // Drive brightness through the basic material colour multiplier.
            const e = Math.max(0.4, Math.min(2.0, screenEmissive));
            s.screenMat.color.setRGB(e, e, e);
        }
    }, [
        ready, screenX, screenY, screenTilt, screenEmissive,
        spotIntensity, spotWidth, floorTone, accentColor, bgTone, floorReflection,
    ]);
    /* ── Resize ── */
    React.useEffect(() => {
        if (!ready)
            return;
        const s = st.current;
        if (!s.renderer || !s.camera)
            return;
        const w = Math.max(2, Math.floor(size.width || 1100));
        const h = Math.max(2, Math.floor(size.height || 760));
        s.renderer.setSize(w, h, false);
        s.camera.aspect = w / h;
        s.camera.updateProjectionMatrix();
        if (s.beamCamera) {
            s.beamCamera.aspect = w / h;
            s.beamCamera.updateProjectionMatrix();
        }
        if (s.moteMat)
            s.moteMat.uniforms.u_dpr.value = s.renderer.getPixelRatio();
        // Half-resolution render target sized in PIXELS (not CSS), with the
        // volumetric DPR pinned to 1.0. So RT pixels = (cssW / 2, cssH / 2).
        // On a 1920×1080 canvas at main DPR 1.5 that's 960×540 — a 7× drop
        // in fragments vs the 1.5-DPR main pass.
        const rtW = Math.max(2, Math.floor(w / 2));
        const rtH = Math.max(2, Math.floor(h / 2));
        if (s.beamRT && (s.beamRTw !== rtW || s.beamRTh !== rtH)) {
            s.beamRT.setSize(rtW, rtH);
            s.beamRTw = rtW;
            s.beamRTh = rtH;
        }
    }, [ready, size.width, size.height]);
    /* ── Animation loop ── */
    useHeroAnimationFrame(rootRef, ({ delta, elapsed }) => {
        const s = st.current;
        if (!s.renderer || !s.scene || !s.camera)
            return;
        const dt = Math.min(0.05, Math.max(0.001, delta));
        // ── Reveal ramp: single continuous curve  r = 1 - exp(-t/τ) ──
        const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
        const tRev = (now - s.revealStartMs) / 1000;
        const tau = Math.max(0.05, revealDuration) / 3.0; // ~95% by revealDuration
        const reveal = reducedMotion ? 1 : Math.min(1, 1 - Math.exp(-tRev / tau));
        // Screen scales 0.86→1.0 and fades in via colour multiply + opacity-ish.
        if (s.screenGroup) {
            const sc = 0.86 + 0.14 * reveal;
            s.screenGroup.scale.set(sc, sc, sc);
        }
        // Glow + beams + motes ramp on the same curve.
        if (s.glowMat)
            s.glowMat.uniforms.u_intensity.value = 0.85 * reveal;
        if (s.beamMat) {
            s.beamMat.uniforms.u_reveal.value = reveal;
            s.beamMat.uniforms.u_fog.value = 0.6 + 0.5 * Math.max(0, Math.min(2, particleDensity));
        }
        if (s.moteMat)
            s.moteMat.uniforms.u_reveal.value = reveal;
        // Floor pool ramps with intensity.
        if (s.floorMat)
            s.floorMat.uniforms.u_poolIntensity.value = 0.7 * reveal;
        // ── Sweep the cone axes ──
        const sweepRad = reducedMotion ? 0 : elapsed * 2 * Math.PI * Math.max(0, sweepSpeed);
        const beam = s.beamMat;
        if (beam) {
            const apexArr = beam.uniforms.u_apex.value;
            const baseArr = beam.uniforms.u_base.value;
            const colArr = beam.uniforms.u_color.value;
            // Reuse module-level scratch colors — was 2 allocs/frame.
            const c1 = _scratchCol1.set(spotColor);
            const c2 = _scratchCol2.set(spotColor2);
            const data = s.coneData;
            for (let i = 0; i < data.length && i < MAX_SPOTS; i++) {
                const d = data[i];
                const sx = d.baseX + Math.sin(sweepRad + d.phase) * d.amp;
                baseArr[i].set(sx, BEAM_BOT_Y, d.baseZ);
                // Apex sweeps a touch less so the cone rakes, not slides.
                apexArr[i].set(d.apexX + Math.sin(sweepRad + d.phase) * d.amp * 0.35, BEAM_TOP_Y, d.apexZ);
                colArr[i].copy(d.colorKind === 0 ? c1 : c2);
            }
            beam.uniforms.u_cameraPos.value.copy(s.camera.position);
            beam.uniforms.u_time.value = reducedMotion ? 0 : elapsed;
        }
        if (s.moteMat) {
            s.moteMat.uniforms.u_time.value = reducedMotion ? elapsed * 0.4 : elapsed;
            // Mutate the existing uniform color in place — was 1 alloc/frame.
            s.moteMat.uniforms.u_color.value.set(spotColor);
        }
        // ── Camera: Lissajous drift + parallax + (scroll) dolly ──
        const px = (input?.x ?? 0.5) * 2 - 1; // -1..1
        const py = (input?.y ?? 0.5) * 2 - 1; // -1..1
        const par = Math.max(0, Math.min(1.2, parallaxStrength));
        // In scroll mode, input.y is scroll progress (0 top → 1 bottom). Use
        // it to dolly the camera IN toward the screen — the "scroll-triggered
        // continuation". Otherwise parallax tilts the camera.
        let targetYaw;
        let targetPitch;
        let targetDolly = 0;
        if (inputMode === 'scroll') {
            const sp = input?.y ?? 0; // 0..1
            targetYaw = 0;
            targetPitch = 0;
            targetDolly = sp * 2.2; // push up to 2.2 world units closer
        }
        else {
            targetYaw = -px * 0.18 * par;
            targetPitch = py * 0.10 * par;
        }
        const ease = 1 - Math.exp(-dt * 4.0);
        s.camYaw += (targetYaw - s.camYaw) * ease;
        s.camPitch += (targetPitch - s.camPitch) * ease;
        s.camDolly += (targetDolly - s.camDolly) * ease;
        // Slow autonomous Lissajous drift.
        const drift = reducedMotion ? 0 : Math.max(0, Math.min(1.5, cameraDrift));
        const dx = Math.sin(elapsed * 0.16) * 0.55 * drift;
        const dy = Math.sin(elapsed * 0.11 + 1.3) * 0.28 * drift;
        const baseZ = 7.2 - s.camDolly;
        s.camera.position.set(dx + s.camYaw * 2.2, 0.2 + dy + s.camPitch * 1.6, baseZ);
        s.camera.lookAt(s.screenGroup ? s.screenGroup.position.x * 0.6 : 0, 0.05, 0);
        // Sync the beam camera to the main camera (same transform + frustum).
        if (s.beamCamera) {
            s.beamCamera.position.copy(s.camera.position);
            s.beamCamera.quaternion.copy(s.camera.quaternion);
            s.beamCamera.updateMatrixWorld();
        }
        // ── Volumetric pass: half-res RT, gated to every other frame ──
        // Visually the swept cones evolve slowly enough that 30fps updates are
        // indistinguishable from 60fps for this content. The composite over
        // the main scene still runs every frame, so motion of geometry in
        // front of the beam stays buttery.
        s.frameCount = (s.frameCount | 0) + 1;
        // First frame always renders so the beam appears immediately; after
        // that gate to every other frame (or every 4th if reduced motion).
        const shouldUpdateVolumetric = s.frameCount <= 1
            || (!reducedMotion ? ((s.frameCount % 2) === 0) : ((s.frameCount % 4) === 0));
        if (s.beamRT && s.beamScene && s.beamCamera && shouldUpdateVolumetric) {
            const prevTarget = s.renderer.getRenderTarget();
            s.renderer.setRenderTarget(s.beamRT);
            s.renderer.setClearColor(0x000000, 0);
            s.renderer.clear(true, true, true);
            s.renderer.render(s.beamScene, s.beamCamera);
            s.renderer.setRenderTarget(prevTarget);
        }
        // Main scene (everything BUT the volumetric beam).
        s.renderer.render(s.scene, s.camera);
        // Composite the half-res volumetric RT additively over the main
        // framebuffer. autoClear is on by default — turn it off for this draw
        // so we don't wipe what we just rendered.
        if (s.compositeScene && s.compositeCamera) {
            const prevAutoClear = s.renderer.autoClear;
            s.renderer.autoClear = false;
            s.renderer.render(s.compositeScene, s.compositeCamera);
            s.renderer.autoClear = prevAutoClear;
        }
    });
    return (_jsx("canvas", { ref: canvasRef, className: "crazygl-fms-canvas", "aria-hidden": "true" }));
}
