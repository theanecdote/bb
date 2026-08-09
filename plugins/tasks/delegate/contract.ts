import { defineRpcContract } from "@bb/plugin-sdk";
import { z } from "zod";

const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

const idSchema = z.string().regex(ULID_PATTERN, "must be a ULID");
const threadIdSchema = z.string().startsWith("thr_");

export const delegationRpcContract = defineRpcContract({
  delegate: {
    input: z
      .object({
        taskId: idSchema,
        presetId: idSchema,
        extraInstructions: z.string().max(8_000).optional(),
      })
      .strict(),
    output: z.object({ threadId: threadIdSchema }).strict(),
  },
  delegateMany: {
    input: z
      .object({
        invocationId: z.string().min(1).max(100),
        taskIds: z
          .array(idSchema)
          .min(1)
          .max(25)
          .refine(
            (ids) => new Set(ids).size === ids.length,
            "task IDs must be unique",
          ),
        presetId: idSchema.optional(),
        bbProjectId: z.string().startsWith("proj_").optional(),
        start: z.boolean(),
        extraInstructions: z.string().max(8_000).optional(),
      })
      .strict(),
    output: z
      .object({
        results: z.array(
          z.discriminatedUnion("ok", [
            z
              .object({
                ok: z.literal(true),
                taskId: idSchema,
                threadId: threadIdSchema.optional(),
                claimed: z.boolean(),
              })
              .strict(),
            z
              .object({
                ok: z.literal(false),
                taskId: idSchema,
                error: z
                  .object({
                    code: z.enum([
                      "task_not_found",
                      "preset_not_found",
                      "project_not_linked",
                      "spawn_target_invalid",
                      "inactive_mapping",
                      "linear_write_failed",
                      "rate_limited",
                      "spawn_failed",
                    ]),
                    message: z.string(),
                    retryAt: z.string().optional(),
                  })
                  .strict(),
              })
              .strict(),
          ]),
        ),
      })
      .strict(),
  },
  // Plugin RPC names cannot contain dots, so this is the wire spelling of
  // the conceptual `taskThreads.attach` operation.
  taskThreadsAttach: {
    input: z.object({ taskId: idSchema, threadId: threadIdSchema }).strict(),
    output: z.object({ threadId: threadIdSchema }).strict(),
  },
});

export type DelegationRpcContract = typeof delegationRpcContract;
