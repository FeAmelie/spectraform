import type {
  ControlSnapshotV1,
  JsonValue,
  RenderFrameV1,
  VisualStateV1,
} from "../core/contracts/index.ts";
import { readAudioControlFeaturesV1 } from "../core/contracts/control-snapshot.ts";
import { mapSliceFeaturesImmediate, type SliceMappingStateV1 } from "../mapping/SliceMapping.ts";
import type { FoundationPassId, RenderEvaluationContext, RenderNode } from "./RenderNode.ts";
import { createBaselineVisualState, type VisualEvaluationInput } from "./VisualState.ts";
import { BackgroundPass } from "./passes/BackgroundPass.ts";
import { CompositePass } from "./passes/CompositePass.ts";
import { ContrastPass } from "./passes/ContrastPass.ts";
import { DeformationPass } from "./passes/DeformationPass.ts";
import { FxPass } from "./passes/FxPass.ts";
import { SVG_FOREGROUND_READY_REQUIRED, SvgForegroundPass } from "./passes/SvgForegroundPass.ts";

export const FG_READY_STATE = "blocked" as const;

export const FOUNDATION_PASS_ORDER = [
  "background",
  "deformation",
  "svg-foreground",
  "fx",
  "contrast",
  "composite",
] as const satisfies readonly FoundationPassId[];

export interface RenderGraphResult {
  readonly visualState: VisualStateV1;
  readonly frame: RenderFrameV1;
  readonly passOrder: readonly FoundationPassId[];
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function hasReactivity(mapping: SliceMappingStateV1): boolean {
  return (
    mapping.overallMask > 0 ||
    mapping.roles.low > 0 ||
    mapping.roles.mid > 0 ||
    mapping.roles.high > 0
  );
}

function applySliceMapping(
  visualState: VisualStateV1,
  frame: RenderFrameV1,
  mapping: SliceMappingStateV1,
): { readonly visualState: VisualStateV1; readonly frame: RenderFrameV1 } {
  if (!hasReactivity(mapping)) return { visualState, frame };

  const roleByLayer: Readonly<Record<string, { readonly id: string; readonly amplitude: number }>> =
    {
      deformation: { id: "low", amplitude: mapping.roles.low },
      "svg-foreground": { id: "mid", amplitude: mapping.roles.mid },
      fx: { id: "high", amplitude: mapping.roles.high },
    };
  const layers = visualState.layers.map((layer) => {
    const role = roleByLayer[layer.layerId];
    if (role !== undefined) {
      return {
        ...layer,
        properties: {
          ...layer.properties,
          sliceRole: role.id,
          sliceRoleAmplitude: role.amplitude,
        },
      };
    }
    if (layer.layerId === "composite") {
      return {
        ...layer,
        properties: { ...layer.properties, overallMaskAmplitude: mapping.overallMask },
      };
    }
    return layer;
  });

  const sliceReactivity: JsonValue = {
    overallMask: mapping.overallMask,
    roles: {
      low: mapping.roles.low,
      mid: mapping.roles.mid,
      high: mapping.roles.high,
    },
  };
  const mappedState: VisualStateV1 = {
    ...visualState,
    layers,
    metadata: { ...visualState.metadata, sliceReactivity },
  };

  const sourcePixels = frame.pixels;
  if (!sourcePixels) return { visualState: mappedState, frame };
  const data = [...sourcePixels.data];
  for (let offset = 0; offset < data.length; offset += 4) {
    const overallGain = 1 + mapping.overallMask * 0.2;
    data[offset] = clampByte((data[offset] as number) * overallGain + mapping.roles.low * 24);
    data[offset + 1] = clampByte(
      (data[offset + 1] as number) * overallGain + mapping.roles.mid * 24,
    );
    data[offset + 2] = clampByte(
      (data[offset + 2] as number) * overallGain + mapping.roles.high * 24,
    );
  }
  return {
    visualState: mappedState,
    frame: { ...frame, pixels: { ...sourcePixels, data } },
  };
}

export class RenderGraph {
  readonly #nodes: readonly RenderNode[];

  constructor(
    nodes: readonly RenderNode[] = [
      new BackgroundPass(),
      new DeformationPass(),
      new SvgForegroundPass(),
      new FxPass(),
      new ContrastPass(),
      new CompositePass(),
    ],
  ) {
    if (SVG_FOREGROUND_READY_REQUIRED !== false || FG_READY_STATE !== "blocked") {
      throw new Error("Passive SVG preview must not advance FG-READY");
    }
    const ids = nodes.map((node) => node.id);
    if (JSON.stringify(ids) !== JSON.stringify(FOUNDATION_PASS_ORDER)) {
      throw new Error(
        `RenderGraph requires exact pass order: ${FOUNDATION_PASS_ORDER.join(" -> ")}`,
      );
    }
    this.#nodes = [...nodes];
  }

  evaluate(input: VisualEvaluationInput, controls?: ControlSnapshotV1): RenderGraphResult {
    let context: RenderEvaluationContext = {
      input,
      visualState: createBaselineVisualState(input),
      passOrder: [] as readonly FoundationPassId[],
    };
    for (const node of this.#nodes) context = node.evaluate(context);
    if (!context.frame) throw new Error("Composite pass did not produce a RenderFrame v1");
    const mapped = controls
      ? applySliceMapping(
          context.visualState,
          context.frame,
          mapSliceFeaturesImmediate(readAudioControlFeaturesV1(controls)),
        )
      : { visualState: context.visualState, frame: context.frame };
    return {
      visualState: mapped.visualState,
      frame: mapped.frame,
      passOrder: context.passOrder,
    };
  }
}
