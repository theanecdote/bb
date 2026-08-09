import { z } from "zod";

import type {
  LinearAssignedSnapshot,
  LinearClient,
  LinearIssue,
  LinearIssueBlocking,
  LinearIssueUpdate,
  LinearLabel,
  LinearProject,
  LinearWorkflowState,
} from "./types";

const API_URL = "https://api.linear.app/graphql";
const MAX_PAGES = 100;
const MAX_ISSUES = 10_000;
const BATCH_SIZE = 50;

const teamSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
});
const stateSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  position: z.number(),
});
const projectRefSchema = z.object({ id: z.string(), name: z.string() });
const userSchema = z.object({
  id: z.string(),
  name: z.string(),
  displayName: z.string(),
  initials: z.string(),
  avatarUrl: z.url().nullable(),
});
const projectColorSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, "Expected a six-digit hex color");
const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  icon: z.string().nullable(),
  color: projectColorSchema,
});
const labelSchema = z.object({
  id: z.string(),
  name: z.string(),
  color: projectColorSchema,
  team: z.object({ id: z.string() }).nullable(),
});
const pageInfoSchema = z.object({
  hasNextPage: z.boolean(),
  endCursor: z.string().nullable(),
});
const isoTimestampSchema = z.iso.datetime({ offset: true });
const calendarDateSchema = z.iso.date();
const linearIssueUrlSchema = z.url().refine((value) => {
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    url.hostname === "linear.app" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    url.pathname.split("/").includes("issue")
  );
}, "Expected a canonical Linear issue URL");
const relatedIssueSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  url: linearIssueUrlSchema,
});
const relationSchema = z.object({
  type: z.string(),
  issue: relatedIssueSchema,
  relatedIssue: relatedIssueSchema,
});
const boundedConnection = <T extends z.ZodType>(node: T) =>
  z
    .object({ nodes: z.array(node), pageInfo: pageInfoSchema })
    .refine((connection) => !connection.pageInfo.hasNextPage, {
      message: "Nested Linear result limit exceeded",
    });
const issueSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  priority: z.number().int().min(0).max(4),
  dueDate: calendarDateSchema.nullable(),
  url: linearIssueUrlSchema,
  updatedAt: isoTimestampSchema,
  archivedAt: isoTimestampSchema.nullable(),
  assignee: userSchema.nullable(),
  project: projectRefSchema.nullable(),
  labelIds: z.array(z.string()),
  team: teamSchema,
  state: stateSchema,
});
const issueBlockingNodeSchema = z.object({
  id: z.string(),
  relations: boundedConnection(relationSchema),
  inverseRelations: boundedConnection(relationSchema),
});
const graphQLErrorsSchema = z
  .array(
    z
      .object({
        message: z.string().optional(),
        extensions: z
          .object({ code: z.string().optional() })
          .passthrough()
          .optional(),
      })
      .passthrough(),
  )
  .optional();
const envelopeSchema = z.object({ errors: graphQLErrorsSchema }).passthrough();
const assignedSchema = z.object({
  data: z.object({
    viewer: z.object({
      id: z.string(),
      name: z.string(),
      displayName: z.string(),
      assignedIssues: z.object({
        nodes: z.array(issueSchema),
        pageInfo: pageInfoSchema,
      }),
    }),
  }),
});
const viewerSchema = z.object({ data: z.object({ viewer: userSchema }) });
const issuesSchema = z.object({
  data: z.object({ issues: z.object({ nodes: z.array(issueSchema) }) }),
});
const statesSchema = z.object({
  data: z.object({
    workflowStates: z.object({
      nodes: z.array(stateSchema),
      pageInfo: pageInfoSchema,
    }),
  }),
});
const projectsSchema = z.object({
  data: z.object({
    projects: z.object({
      nodes: z.array(projectSchema),
      pageInfo: pageInfoSchema,
    }),
  }),
});
const projectIssuesSchema = z.object({
  data: z.object({
    issues: z.object({
      nodes: z.array(issueSchema),
      pageInfo: pageInfoSchema,
    }),
  }),
});
const labelsSchema = z.object({
  data: z.object({
    issueLabels: z.object({
      nodes: z.array(labelSchema),
      pageInfo: pageInfoSchema,
    }),
  }),
});
const issueBlockingSchema = z.object({
  data: z.object({
    issues: z.object({ nodes: z.array(issueBlockingNodeSchema) }),
  }),
});
const updateSchema = z.object({
  data: z.object({
    issueUpdate: z.object({ success: z.literal(true), issue: issueSchema }),
  }),
});
const commentSchema = z.object({
  data: z.object({
    commentCreate: z.object({
      success: z.literal(true),
      comment: z.object({ id: z.string() }),
    }),
  }),
});

export class LinearApiError extends Error {
  readonly name = "LinearApiError";
  constructor(
    readonly code: "LINEAR_RATE_LIMITED" | "LINEAR_API_ERROR",
    message: string,
    readonly retryAt?: Date,
    readonly rejectedCredentials = false,
  ) {
    super(message);
  }
}

/** Internal control flow only: callers can cancel without recording an API failure. */
export class LinearRequestCanceled extends Error {
  readonly name = "LinearRequestCanceled";
  constructor() {
    super("Linear request canceled");
  }
}

export interface CreateLinearClientOptions {
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

const ISSUE_FIELDS = `id identifier title description priority dueDate url updatedAt archivedAt assignee { id name displayName initials avatarUrl } project { id name } labelIds team { id key name } state { id name type position }`;
const QUERIES = {
  Viewer: `query Viewer { viewer { id name displayName initials avatarUrl } }`,
  ViewerAssignedIssues: `query ViewerAssignedIssues($after: String) { viewer { id name displayName assignedIssues(first: 100, after: $after, filter: { state: { type: { nin: ["completed", "canceled", "duplicate"] } } }) { nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor } } } }`,
  IssuesByIds: `query IssuesByIds($ids: [ID!]!, $includeArchived: Boolean!) { issues(first: 50, filter: { id: { in: $ids } }, includeArchived: $includeArchived) { nodes { ${ISSUE_FIELDS} } } }`,
  TeamStates: `query TeamStates($teamId: ID!, $after: String) { workflowStates(first: 100, after: $after, filter: { team: { id: { eq: $teamId } } }) { nodes { id name type position } pageInfo { hasNextPage endCursor } } }`,
  Projects: `query Projects($after: String) { projects(first: 100, after: $after, includeArchived: false) { nodes { id name icon color } pageInfo { hasNextPage endCursor } } }`,
  ActiveProjectIssues: `query ActiveProjectIssues($projectIds: [ID!]!, $after: String) { issues(first: 100, after: $after, filter: { project: { id: { in: $projectIds } }, state: { type: { nin: ["completed", "canceled", "duplicate"] } } }) { nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor } } }`,
  IssueLabels: `query IssueLabels($after: String) { issueLabels(first: 100, after: $after, includeArchived: false) { nodes { id name color team { id } } pageInfo { hasNextPage endCursor } } }`,
  IssueBlocking: `query IssueBlocking($ids: [ID!]!) { issues(first: 25, filter: { id: { in: $ids } }) { nodes { id relations(first: 100) { nodes { type issue { id identifier title url } relatedIssue { id identifier title url } } pageInfo { hasNextPage endCursor } } inverseRelations(first: 100) { nodes { type issue { id identifier title url } relatedIssue { id identifier title url } } pageInfo { hasNextPage endCursor } } } } }`,
  UpdateIssue: `mutation UpdateIssue($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { ${ISSUE_FIELDS} } } }`,
  CreateComment: `mutation CreateComment($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { success comment { id } } }`,
} as const;

function retryAt(headers: Headers): Date | undefined {
  const now = Date.now();
  const maximum = now + 60 * 60_000;
  const candidates: number[] = [];
  const retry = headers.get("retry-after");
  if (retry) {
    const seconds = Number(retry);
    const value = Number.isFinite(seconds)
      ? now + seconds * 1000
      : Date.parse(retry);
    if (Number.isFinite(value)) candidates.push(value);
  }
  for (const name of [
    "x-ratelimit-requests-reset",
    "x-ratelimit-endpoint-requests-reset",
    "x-ratelimit-complexity-reset",
  ]) {
    const raw = headers.get(name);
    if (!raw) continue;
    const value = Number(raw);
    if (Number.isFinite(value)) candidates.push(value);
  }
  return candidates.length
    ? new Date(Math.min(Math.max(...candidates), maximum))
    : undefined;
}

export function createLinearClient(
  options: CreateLinearClientOptions,
): LinearClient {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;

  async function request<T>(
    operationName: keyof typeof QUERIES,
    variables: Record<string, unknown>,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) controller.abort();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const response = await fetchImpl(API_URL, {
        method: "POST",
        headers: {
          Authorization: options.apiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query: QUERIES[operationName],
          operationName,
          variables,
        }),
        signal: controller.signal,
      });
      let json: unknown;
      try {
        json = await response.json();
      } catch {
        if (response.status === 429)
          throw new LinearApiError(
            "LINEAR_RATE_LIMITED",
            "Linear is rate limited. Try again later.",
            retryAt(response.headers),
          );
        if (response.status === 401)
          throw new LinearApiError(
            "LINEAR_API_ERROR",
            "Linear authentication failed.",
            undefined,
            true,
          );
        throw new LinearApiError(
          "LINEAR_API_ERROR",
          "Linear returned an invalid response.",
        );
      }
      const envelope = envelopeSchema.safeParse(json);
      const graphQLErrors = envelope.success
        ? (envelope.data.errors ?? [])
        : [];
      if (
        response.status === 429 ||
        graphQLErrors.some((error) => error.extensions?.code === "RATELIMITED")
      )
        throw new LinearApiError(
          "LINEAR_RATE_LIMITED",
          "Linear is rate limited. Try again later.",
          retryAt(response.headers),
        );
      if (
        response.status === 401 ||
        graphQLErrors.some(
          (error) => error.extensions?.code === "AUTHENTICATION_ERROR",
        )
      )
        throw new LinearApiError(
          "LINEAR_API_ERROR",
          "Linear authentication failed.",
          undefined,
          true,
        );
      if (!response.ok || !envelope.success || graphQLErrors.length > 0)
        throw new LinearApiError(
          "LINEAR_API_ERROR",
          `Linear API request failed (${operationName}).`,
        );
      const parsed = schema.safeParse(json);
      if (!parsed.success)
        throw new LinearApiError(
          "LINEAR_API_ERROR",
          "Linear returned an invalid response.",
        );
      return parsed.data;
    } catch (error) {
      if (error instanceof LinearApiError) throw error;
      if (signal?.aborted && !timedOut) throw new LinearRequestCanceled();
      throw new LinearApiError(
        "LINEAR_API_ERROR",
        timedOut
          ? `Linear request timed out (${operationName}).`
          : `Linear API request failed (${operationName}).`,
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  return {
    async viewer(signal) {
      const result = await request("Viewer", {}, viewerSchema, signal);
      return result.data.viewer;
    },
    async viewerAssignedIssues(signal) {
      const issues: LinearIssue[] = [];
      let after: string | null = null;
      let viewerId = "";
      let viewerName = "";
      for (let page = 0; page < MAX_PAGES; page++) {
        const result: z.infer<typeof assignedSchema> = await request(
          "ViewerAssignedIssues",
          { after },
          assignedSchema,
          signal,
        );
        viewerId = result.data.viewer.id;
        viewerName = result.data.viewer.name;
        issues.push(...result.data.viewer.assignedIssues.nodes);
        if (issues.length > MAX_ISSUES)
          throw new LinearApiError(
            "LINEAR_API_ERROR",
            "Linear issue result limit exceeded.",
          );
        const info: z.infer<typeof pageInfoSchema> =
          result.data.viewer.assignedIssues.pageInfo;
        if (!info.hasNextPage)
          return {
            viewerId,
            viewerName,
            viewerDisplayName: result.data.viewer.displayName,
            issues,
          } satisfies LinearAssignedSnapshot;
        if (!info.endCursor)
          throw new LinearApiError(
            "LINEAR_API_ERROR",
            "Linear returned invalid pagination data.",
          );
        after = info.endCursor;
      }
      throw new LinearApiError(
        "LINEAR_API_ERROR",
        "Linear page limit exceeded.",
      );
    },
    async projects(signal) {
      const projects: LinearProject[] = [];
      let after: string | null = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const result: z.infer<typeof projectsSchema> = await request(
          "Projects",
          { after },
          projectsSchema,
          signal,
        );
        projects.push(...result.data.projects.nodes);
        const info = result.data.projects.pageInfo;
        if (!info.hasNextPage) return projects;
        if (!info.endCursor)
          throw new LinearApiError(
            "LINEAR_API_ERROR",
            "Linear returned invalid pagination data.",
          );
        after = info.endCursor;
      }
      throw new LinearApiError(
        "LINEAR_API_ERROR",
        "Linear page limit exceeded.",
      );
    },
    async activeProjectIssues(projectIds, signal) {
      if (projectIds.length === 0) return [];
      const issues: LinearIssue[] = [];
      let after: string | null = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const result: z.infer<typeof projectIssuesSchema> = await request(
          "ActiveProjectIssues",
          { projectIds, after },
          projectIssuesSchema,
          signal,
        );
        issues.push(...result.data.issues.nodes);
        if (issues.length > MAX_ISSUES)
          throw new LinearApiError(
            "LINEAR_API_ERROR",
            "Linear issue result limit exceeded.",
          );
        const info = result.data.issues.pageInfo;
        if (!info.hasNextPage) return issues;
        if (!info.endCursor)
          throw new LinearApiError(
            "LINEAR_API_ERROR",
            "Linear returned invalid pagination data.",
          );
        after = info.endCursor;
      }
      throw new LinearApiError(
        "LINEAR_API_ERROR",
        "Linear page limit exceeded.",
      );
    },
    async issueLabels(signal) {
      const labels: LinearLabel[] = [];
      let after: string | null = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const result: z.infer<typeof labelsSchema> = await request(
          "IssueLabels",
          { after },
          labelsSchema,
          signal,
        );
        labels.push(...result.data.issueLabels.nodes);
        const info = result.data.issueLabels.pageInfo;
        if (!info.hasNextPage) return labels;
        if (!info.endCursor)
          throw new LinearApiError(
            "LINEAR_API_ERROR",
            "Linear returned invalid pagination data.",
          );
        after = info.endCursor;
      }
      throw new LinearApiError(
        "LINEAR_API_ERROR",
        "Linear page limit exceeded.",
      );
    },
    async blockingRelationsByIssueIds(ids, signal) {
      const blocking: LinearIssueBlocking[] = [];
      for (let start = 0; start < ids.length; start += 25) {
        const result = await request(
          "IssueBlocking",
          { ids: ids.slice(start, start + 25) },
          issueBlockingSchema,
          signal,
        );
        blocking.push(
          ...result.data.issues.nodes.map((node) => ({
            linearIssueId: node.id,
            blocks: node.relations.nodes
              .filter((relation) => relation.type === "blocks")
              .map((relation) => relation.relatedIssue),
            blockedBy: node.inverseRelations.nodes
              .filter((relation) => relation.type === "blocks")
              .map((relation) => relation.issue),
          })),
        );
      }
      return blocking;
    },
    async issuesByIds(ids, signal) {
      const issues: LinearIssue[] = [];
      for (let start = 0; start < ids.length; start += BATCH_SIZE) {
        const result = await request(
          "IssuesByIds",
          { ids: ids.slice(start, start + BATCH_SIZE), includeArchived: true },
          issuesSchema,
          signal,
        );
        issues.push(...result.data.issues.nodes);
      }
      return issues;
    },
    async teamStates(teamId, signal) {
      const states: LinearWorkflowState[] = [];
      let after: string | null = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const result: z.infer<typeof statesSchema> = await request(
          "TeamStates",
          { teamId, after },
          statesSchema,
          signal,
        );
        states.push(...result.data.workflowStates.nodes);
        const info: z.infer<typeof pageInfoSchema> =
          result.data.workflowStates.pageInfo;
        if (!info.hasNextPage) return states;
        if (!info.endCursor)
          throw new LinearApiError(
            "LINEAR_API_ERROR",
            "Linear returned invalid pagination data.",
          );
        after = info.endCursor;
      }
      throw new LinearApiError(
        "LINEAR_API_ERROR",
        "Linear page limit exceeded.",
      );
    },
    async updateIssue(id, input, signal) {
      const result = await request(
        "UpdateIssue",
        { id, input: input satisfies LinearIssueUpdate },
        updateSchema,
        signal,
      );
      return result.data.issueUpdate.issue;
    },
    async createComment(issueId, body, signal) {
      const result = await request(
        "CreateComment",
        { issueId, body },
        commentSchema,
        signal,
      );
      return result.data.commentCreate.comment;
    },
  };
}
