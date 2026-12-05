import { z } from "zod";

import { versionedConfigV1 } from "../schema-version.ts";

export const safeSvgAssetMetadataSchemaV1 = z.strictObject({
  schema_version: z.literal(1),
  content_sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  sanitizer_revision: z.literal("passive-svg-v1"),
  source_policy: z.literal("immutable"),
});

export const assetConfigSchemaV1 = versionedConfigV1
  .extend({
    id: z.string().min(1),
    source: z.looseObject({
      kind: z.enum(["local-file", "generated-test"]),
      opaque_ref: z.string().min(1),
      content_sha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/u)
        .optional(),
    }),
    original_policy: z.literal("immutable"),
    normalized_working_copy_ref: z.string().min(1).optional(),
    safe_svg: safeSvgAssetMetadataSchemaV1.optional(),
  })
  .superRefine((asset, context) => {
    if (asset.safe_svg && asset.source.content_sha256 !== asset.safe_svg.content_sha256) {
      context.addIssue({
        code: "custom",
        path: ["safe_svg", "content_sha256"],
        message: "safe SVG digest must match the immutable source digest",
      });
    }
  });

export type AssetConfigV1 = z.infer<typeof assetConfigSchemaV1>;
