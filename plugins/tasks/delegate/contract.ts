import { defineRpcContract } from "@bb/plugin-sdk";
import { z } from "zod";

const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

const idSchema = z.string().regex(ULID_PATTERN, "must be a ULID");
const threadIdSchema = z.string().startsWith("thr_");
const taskIdsSchema = z
  .array(idSchema)
  .min(1)
  .max(25)
  .refine((ids) => new Set(ids).size === ids.length, "task IDs must be unique");

const delegateManyBase = {
  invocationId: z.string().min(1).max(100),
  taskIds: taskIdsSchema,
  bbProjectId: z.string().startsWith("proj_").optional(),
  expectedViewerId: z.string().min(1).nullable(),
};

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
        ...delegateManyBase,
        start: z.boolean(),
        presetId: idSchema.optional(),
        extraInstructions: z.string().max(8_000).optional(),
      })
      .strict()
      .superRefine((input, context) => {
        if (input.start && !input.presetId)
          context.addIssue({
            code: "custom",
            path: ["presetId"],
            message: "presetId is required when start is true",
          });
        if (!input.start && input.presetId !== undefined)
          context.addIssue({
            code: "custom",
            path: ["presetId"],
            message: "presetId is not allowed when start is false",
          });
        if (!input.start && input.extraInstructions !== undefined)
          context.addIssue({
            code: "custom",
            path: ["extraInstructions"],
            message: "extraInstructions is not allowed when start is false",
          });
      }),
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
                      "viewer_changed",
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
  executionTargetsList: {
    input: z.object({ taskIds: taskIdsSchema }).strict(),
    output: z
      .object({
        results: z.array(
          z
            .object({
              taskId: idSchema,
              target: z
                .object({
                  bbProjectId: z.string().startsWith("proj_"),
                  source: z.enum(["task", "linear_project", "tracker_project"]),
                })
                .nullable(),
            })
            .strict(),
        ),
      })
      .strict(),
  },
  executionTargetsSet: {
    input: z
      .object({
        taskIds: taskIdsSchema,
        bbProjectId: z.string().startsWith("proj_"),
        expectedViewerId: z.string().min(1).nullable(),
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
                claimed: z.boolean(),
                ownership: z.enum(["claimed", "unchanged", "local"]),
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
                      "project_not_linked",
                      "spawn_target_invalid",
                      "inactive_mapping",
                      "linear_write_failed",
                      "viewer_changed",
                      "rate_limited",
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
  executionTargetsClear: {
    input: z.object({ taskIds: taskIdsSchema }).strict(),
    output: z
      .object({ results: z.array(z.object({ taskId: idSchema }).strict()) })
      .strict(),
  },
  // Plugin RPC names cannot contain dots, so this is the wire spelling of
  // the conceptual `taskThreads.attach` operation.
  taskThreadsAttach: {
    input: z.object({ taskId: idSchema, threadId: threadIdSchema }).strict(),
    output: z.object({ threadId: threadIdSchema }).strict(),
  },
  taskThreadsAttachMany: {
    input: z
      .object({
        taskIds: taskIdsSchema,
        threadId: threadIdSchema,
        bbProjectId: z.string().startsWith("proj_"),
        expectedViewerId: z.string().min(1).nullable(),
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
                threadId: threadIdSchema,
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
                      "thread_ineligible",
                      "inactive_mapping",
                      "viewer_changed",
                      "linear_write_failed",
                      "rate_limited",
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
});

export type DelegationRpcContract = typeof delegationRpcContract;
