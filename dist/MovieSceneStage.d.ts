import * as React from 'react';
interface StageProps {
    rootRef: React.RefObject<HTMLElement | null>;
    size: {
        width: number;
        height: number;
        dpr: number;
    };
    input: {
        x: number;
        y: number;
        active: boolean;
        mode?: string;
    };
    inputMode: string;
    reducedMotion: boolean;
    screenMedia: string;
    screenScale: number;
    screenX: number;
    screenY: number;
    screenTilt: number;
    screenEmissive: number;
    spotCount: number;
    spotColor: string;
    spotColor2: string;
    spotIntensity: number;
    spotWidth: number;
    sweepSpeed: number;
    particleDensity: number;
    floorReflection: number;
    accentColor: string;
    cameraDrift: number;
    parallaxStrength: number;
    revealDuration: number;
    bgTone: string;
    floorTone: string;
}
export default function MovieSceneStage(props: StageProps): import("react/jsx-runtime").JSX.Element;
export {};
