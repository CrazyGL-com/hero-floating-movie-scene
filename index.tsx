import * as React from 'react';
import CrazyGLWrapper, {
	useContent,
	useHeroReady,
	type HeroComponentProps,
} from '@crazygl/core';
import metadata from './metadata.json';
import './style.css';

/* ─────────────────────────────────────────────────────────────────────────
   Floating Movie Scene — Three.js stage.

   The product demo is presented as a mini cinematic scene: a floating screen
   (your screenshot or product video) hangs in a dark 3D stage, lit by
   sweeping volumetric spotlights cutting through hanging dust, with a soft
   reflection pooling on the floor and a slow cinematic camera drift. Reads
   like a launch trailer embedded into the hero.

   Physics statement
     - Volumetric spotlight cones: each spotlight is a slim cone of illuminated
       fog. We render a bounding box around each cone and ray-march it on the
       GPU, accumulating emission with Beer-Lambert transmittance:
           T   *= exp(-σ · step)
           col += emission · T · step
       Density(p) = radial Gaussian about the (swept) cone axis × a vertical
       envelope × drifting dust noise. The cones sweep laterally on a slow
       sinusoidal cycle (baseX + sin(phase)·amp) — that's the "spotlight
       sweep". References: Beer-Lambert (Bouguer 1729 / Lambert 1760 /
       Beer 1852); iquilezles.org/articles/raymarchingvolumes.

     - Lights illuminate, they are NOT visible bulbs: the cones are the
       visible VOLUME of scattered light; there is no glowing sphere hanging
       in mid-air. The screen self-illuminates (emissive/basic material), so
       it reads as a lit surface in the dark rather than needing a real
       PointLight aimed at it.

     - Soft glow behind the screen: a single screen-facing additive PLANE with
       a radial-gradient fragment shader (NOT a sphere, NOT a sprite). Reads as
       ambient bloom, never aliases. (SKILL "soft glows are flat planes".)

     - Floor reflection: a second copy of the screen plane, mirrored below the
       floor line, with a vertical alpha-fade gradient so the reflection fades
       out with distance from the screen's base — the cheap planar-reflection
       look without a full render-target Reflector. Plus a soft additive pool
       on the floor under the screen.

     - Dust particles: GPU Points drifting slowly upward with a mandatory
       near-plane alpha fade (smoothstep on view-space depth) so no particle
       freezes against the camera. (SKILL particle catalog.)

     - Screen media: a PlaneGeometry textured with the screenshot (TextureLoader)
       or product video (VideoTexture after loadedmetadata). The plane's aspect
       is DERIVED from the loaded texture, never a slider — a 16:9 screenshot is
       never stretched. Teardown pauses + unloads the video on unmount /
       media-change to break the decoder↔GPU link. (SKILL screenshot/video
       pattern.)

     - Camera: a slow Lissajous drift (two out-of-phase sines) + pointer
       parallax. In SCROLL interactivity mode, scroll progress dollies the
       camera IN toward the screen — the brief's "scroll-triggered
       continuation".

     - Timed reveal: the screen scales + fades in on load along a single
       continuous curve  reveal = 1 - exp(-t/τ)  (no phase machine). The
       spotlights + glow ramp in on the same curve.

   Coordinate spaces
     world     — stage centred at origin; +Y up. Floor plane at y = FLOOR_Y.
                 Screen centre at (screenX, screenY, 0) by default.
     beamLocal — world relative to a cone axis (xz radius = perp distance
                 from that cone's swept axis); y is world y.
     screenUV  — gl_FragCoord.xy / resolution, [0..1]²
     u_input   — runtime unified input in 0..1 (top-left origin). In pointer
                 mode (x,y) is the cursor; in scroll mode y is scroll
                 progress. JS converts to a (-1..1) parallax / dolly nudge.

   References
     - Beer-Lambert: I = I0 · exp(-σ d)
     - Ray-marching volumetrics (Quílez, "Raymarching volumes").
     - three.js Points + additive blending (standard pattern).
     - Reference heroes: hero-stage-screen (sweeping volumetric spots + fog),
       hero-volumetric-beam-logo (ray-marched cone + motes + parallax),
       hero-claymorphism-video-demo (screenshot/video pipeline).
   ───────────────────────────────────────────────────────────────────────── */

const ThreeStage = React.lazy(() => import('./MovieSceneStage'));

function FloatingMovieSceneHero(props: HeroComponentProps) {
	const {
		size,
		input,
		reducedMotion,
		rootRef,
		screenMedia = 'https://crazygl.com/samples/screenshot-video-editor-dark.avif',
		screenScale = 1.0,
		screenX = 0,
		screenY = 0,
		screenTilt = -6,
		screenEmissive = 1.0,
		spotCount = 3,
		spotColor = '#bcd2ff',
		spotColor2 = '#ffb88a',
		spotIntensity = 1.8,
		spotWidth = 0.7,
		sweepSpeed = 0.12,
		particleDensity = 0.9,
		floorReflection = 0.45,
		accentColor = '#7fa6ff',
		cameraDrift = 0.5,
		parallaxStrength = 0.5,
		revealDuration = 1.6,
		bgTone = '#080a12',
		floorTone = '#0c0e18',
	} = props as any;

	const content = useContent(props);
	useHeroReady(props);
	const [mounted, setMounted] = React.useState(false);
	React.useEffect(() => setMounted(true), []);

	const inputMode = (input && (input as any).mode) || 'pointer';

	return (
		<>
			<crazygl-stage
				style={
					{
						position: 'absolute',
						inset: 0,
						zIndex: 0,
						overflow: 'hidden',
						background: `radial-gradient(120% 90% at 50% 38%, ${floorTone} 0%, ${bgTone} 68%, #000 100%)`,
					} as React.CSSProperties
				}
			>
				{mounted ? (
					<React.Suspense fallback={null}>
						<ThreeStage
							rootRef={rootRef}
							size={size}
							input={input}
							inputMode={inputMode}
							reducedMotion={reducedMotion}
							screenMedia={screenMedia}
							screenScale={screenScale}
							screenX={screenX}
							screenY={screenY}
							screenTilt={screenTilt}
							screenEmissive={screenEmissive}
							spotCount={spotCount}
							spotColor={spotColor}
							spotColor2={spotColor2}
							spotIntensity={spotIntensity}
							spotWidth={spotWidth}
							sweepSpeed={sweepSpeed}
							particleDensity={particleDensity}
							floorReflection={floorReflection}
							accentColor={accentColor}
							cameraDrift={cameraDrift}
							parallaxStrength={parallaxStrength}
							revealDuration={revealDuration}
							bgTone={bgTone}
							floorTone={floorTone}
						/>
					</React.Suspense>
				) : null}
			</crazygl-stage>
			<crazygl-content
				style={
					{
						position: 'absolute',
						inset: 0,
						display: 'flex',
						alignItems: 'center',
						justifyContent: 'flex-start',
						zIndex: 1,
						pointerEvents: 'none',
					} as React.CSSProperties
				}
			>
				<div className="crazygl-fms-content">{content.node}</div>
			</crazygl-content>
		</>
	);
}

export { metadata };
export default function FloatingMovieScene(props: any) {
	return <CrazyGLWrapper hero={FloatingMovieSceneHero} metadata={metadata as any} {...props} />;
}
