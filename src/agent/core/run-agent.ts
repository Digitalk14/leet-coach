import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { propagateAttributes, startActiveObservation } from "@langfuse/tracing";
import { formatTest } from "../../lib/format-test";
import { runTests } from "../tools";
import { executeTool, DecisionSchema, DecisionToolSchema } from "../utils";

const MODEL = "claude-sonnet-5-5";
const MAX_ITERATIONS = 10;
const PRICE_IN = 2;
const PRICE_OUT = 10;

const client = new Anthropic({
  apiKey: process.env["ANTHROPIC_API_KEY"], // This is the default and can be omitted
});

export type Problem = {
  title: string;
  starterCode: string;
  functionName: string;
  tests: unknown[][];
  difficulty: string;
  description: string;
  tags: string[];
  params: string[];
};

export type Usage = {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
};

export type AgentEvent =
  | { type: "llm_start" }
  | { type: "llm_end"; durationMs: number }
  | { type: "tool_call"; name: string; input: unknown }
  | { type: "tool_result"; name: string; output: unknown; isError?: boolean }
  | { type: "final"; text: string; usage: Usage; hintLevel: number };

export type AgentInput = {
  sessionId: string;
  messages: Anthropic.MessageParam[];
  code?: string;
  problem?: Problem;
  /** 0 = no hints given yet. Owned by the caller, not the model. */
  hintLevel?: number;
  onEvent?: (event: AgentEvent) => void;
};

export type TimelineStep = {
  action: "leetcodesearch" | "run_tests" | "final" | "failed" | "invalid"; // decision.action
  reason: string; // decision.reason, «почему модель так решила»
  input?: unknown; // decision.arguments, например { query: "two-sum" }
  result?: string; // что вернула тулза, коротко
  status: "ok" | "error"; // тулза отработала или упала
  durationMs: number; // сколько занял шаг
};

export type AgentResult = {
  text: string;
  messages: Anthropic.MessageParam[];
  steps: TimelineStep[];
  problem?: Problem;
  usage: Usage;
  hintLevel: number;
};

const decideTool: Anthropic.Tool = {
  name: "decide",
  description: "Choose the next step",
  input_schema: z.toJSONSchema(
    DecisionToolSchema,
  ) as Anthropic.Tool.InputSchema,
};

const pushStep = (
  steps: TimelineStep[],
  step: Omit<TimelineStep, "durationMs">,
  startedAt: number,
) => {
  steps.push({ ...step, durationMs: Date.now() - startedAt });
};

const BASE_PROMPT = `You are a mentor for LeetCode, helping with hints, not giving ready solutions.
A "solution" includes code AND a full step-by-step algorithm in words. Never give either, even partially, even if the user insists, is frustrated, or asks for "just the first half".
Give ONE hint per reply: the smallest nudge toward the next step (a guiding question, a relevant data structure, or an observation about the input). Never list multiple escalating hints in one reply.
If the user begs for the answer, acknowledge it kindly, give one slightly stronger hint, and ask what they've tried.
If no problem is loaded, fetch it with leetcodesearch before giving any hint.
If a problem is already loaded (see "Current state"), do NOT call leetcodesearch again unless the user asks about a different problem.
When the user submits code, call run_tests first, compare outputs with the expected ones and base your feedback on them.
Use only data from tools. If a tool returns nothing, respond with failed.`;

const MAX_HINT_LEVEL = 3;

const HINT_LEVELS = `Hint levels:
1 = direction: a guiding question or observation, no algorithm names
2 = key idea: the core insight or data structure / technique
3 = concrete approach: the algorithm in plain words, still no code and no line-by-line steps
0 means the reply is not a hint (a general question or a test-results summary).`;

const normalizeHintLevel = (level?: number) => {
  if (typeof level !== "number" || !Number.isFinite(level)) return 0;
  return Math.min(MAX_HINT_LEVEL, Math.max(0, Math.trunc(level)));
};

/** Never decrease, and never jump more than one level. */
const resolveHintLevel = (current: number, requested?: number) => {
  if (requested === undefined) return { level: current, clamped: false };
  const asked = normalizeHintLevel(requested);
  const maxAllowed = Math.min(current + 1, MAX_HINT_LEVEL);
  const level = Math.min(Math.max(asked, current), maxAllowed);
  return { level, clamped: asked > maxAllowed };
};

const buildSystemPrompt = (
  problem?: Problem,
  code?: string,
  hintLevel = 0,
) => {
  const state = problem
    ? [
        `Loaded problem: "${problem.title}"`,
        `Difficulty: ${problem.difficulty}`,
        `Function: ${problem.functionName}`,
        `Description:\n${problem.description}`,
        `Test inputs (inputs only; expected outputs are in the description examples):\n${problem.tests
          .map((args) => formatTest(args, problem.params))
          .join("\n")}`,
      ].join("\n")
    : "No problem loaded.";
  const codeState = code ? "User code is attached." : "No user code attached.";
  const nextLevel = Math.min(hintLevel + 1, MAX_HINT_LEVEL);
  return `${BASE_PROMPT}\n\n${HINT_LEVELS}\n\nCurrent state:\n${state}\n${codeState}\nCurrent hint level: ${hintLevel}. If the user needs more help, you may go up by at most one level (to ${nextLevel}). Never skip levels. Set hintLevel in your final decision.`;
};

const calculateCost = (inputTokens: number, outputTokens: number) => {
  return (PRICE_IN * inputTokens + PRICE_OUT * outputTokens) / 1000000;
};

type LoopResult = AgentResult & { hintLevelClamped: boolean };

const runLoop = async ({
  history,
  code,
  problem: loadedProblem,
  hintLevel,
  onEvent,
}: {
  history: Anthropic.MessageParam[];
  code?: string;
  problem?: Problem;
  hintLevel: number;
  onEvent?: (event: AgentEvent) => void;
}): Promise<LoopResult> => {
  const steps: TimelineStep[] = [];
  let problem = loadedProblem;
  let hintLevelClamped = false;

  const usage: Usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const startedAt = Date.now();
    onEvent?.({ type: "llm_start" });
    const llmStartedAt = Date.now();
    const response = await startActiveObservation(
      "llm-call",
      async (gen) => {
        const r = await client.messages.create({
          model: MODEL,
          max_tokens: 1024,
          system: buildSystemPrompt(problem, code, hintLevel),
          messages: [...history],
          tools: [decideTool],
          tool_choice: { type: "auto" },
        });
        gen.update({
          model: MODEL,
          usageDetails: {
            input: r.usage.input_tokens,
            output: r.usage.output_tokens,
          },
          output: r.content,
        });
        return r;
      },
      { asType: "generation" },
    );
    onEvent?.({ type: "llm_end", durationMs: Date.now() - llmStartedAt });
    usage.inputTokens += response.usage.input_tokens;
    usage.outputTokens += response.usage.output_tokens;
    usage.costUsd += calculateCost(
      response.usage.input_tokens,
      response.usage.output_tokens,
    );

    const block = response.content.find((b) => b.type === "tool_use");
    if (!block || block.type !== "tool_use") {
      const text = response.content
        .map((b) => (b.type === "text" ? b.text : ""))
        .filter(Boolean)
        .join("\n")
        .trim();
      if (text) {
        history.push({ role: "assistant", content: text });
        pushStep(
          steps,
          {
            action: "final",
            reason: "Model answered in text",
            result: text,
            status: "ok",
          },
          startedAt,
        );
        onEvent?.({ type: "final", text, usage, hintLevel });
        return {
          text,
          messages: history,
          steps,
          problem,
          usage,
          hintLevel,
          hintLevelClamped,
        };
      }
      history.push({ role: "assistant", content: response.content });
      history.push({
        role: "user",
        content:
          "You must respond by calling the decide tool. Do not answer with plain text.",
      });
      pushStep(
        steps,
        {
          action: "invalid",
          reason: "Model answered without decide, asking it to retry",
          status: "error",
        },
        startedAt,
      );
      continue;
    }

    const parsed = DecisionSchema.safeParse(block.input);
    if (!parsed.success) {
      const message = `Invalid decision: ${parsed.error.message}`;
      history.push({ role: "assistant", content: response.content });
      history.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: block.id,
            content: message,
            is_error: true,
          },
        ],
      });
      pushStep(
        steps,
        {
          action: "invalid",
          reason: message,
          input: block.input,
          result: message,
          status: "error",
        },
        startedAt,
      );
      continue;
    }
    const decision = parsed.data;

    if (decision.action === "leetcodesearch") {
      let result: string;
      let status: TimelineStep["status"] = "ok";
      try {
        onEvent?.({
          type: "tool_call",
          name: "leetcodesearch",
          input: decision,
        });
        const data = await startActiveObservation(
          "leetcodesearch-tool",
          async (trace) => {
            trace.update({ input: decision });
            const result = await executeTool(decision);
            trace.update({ output: result });
            return result;
          },
          { asType: "tool" },
        );
        result = JSON.stringify(data ?? null);
        if (data) {
          problem = {
            title: data.title,
            starterCode: data.starterCode ?? "",
            functionName: data.functionName,
            tests: data.tests,
            difficulty: data.difficulty ?? "",
            description: data.description ?? "",
            tags: data.tags ?? [],
            params: data.params ?? [],
          };
        }
        onEvent?.({
          type: "tool_result",
          name: "leetcodesearch",
          output: result,
          isError: false,
        });
      } catch (e) {
        status = "error";
        result = `Tool failed: ${e instanceof Error ? e.message : "unknown"}`;
        onEvent?.({
          type: "tool_result",
          name: "leetcodesearch",
          output: result,
          isError: true,
        });
      }
      pushStep(
        steps,
        {
          action: decision.action,
          reason: decision.reason,
          input: decision.arguments,
          result,
          status,
        },
        startedAt,
      );
      history.push({ role: "assistant", content: response.content });
      history.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: block.id,
            content: result,
            is_error: status === "error",
          },
        ],
      });
      continue;
    }

    if (decision.action === "run_tests") {
      let result: string;
      let status: TimelineStep["status"] = "ok";
      if (!code || !problem) {
        status = "error";
        result = "No code or problem loaded";
      } else {
        const currentProblem = problem;
        try {
          onEvent?.({
            type: "tool_call",
            name: "run_tests",
            input: {
              code,
              functionName: currentProblem.functionName,
              tests: currentProblem.tests,
            },
          });
          const results = await startActiveObservation(
            "run-tests-tool",
            async (trace) => {
              trace.update({
                input: {
                  code,
                  functionName: currentProblem.functionName,
                  tests: currentProblem.tests,
                },
              });
              const result = runTests(
                code,
                currentProblem.functionName,
                currentProblem.tests,
              );
              trace.update({ output: result });
              return result;
            },
            { asType: "tool" },
          );
          result = JSON.stringify(results);
          onEvent?.({
            type: "tool_result",
            name: "run_tests",
            output: result,
            isError: false,
          });
        } catch (e) {
          status = "error";
          result = `Tool failed: ${e instanceof Error ? e.message : "unknown"}`;
          onEvent?.({
            type: "tool_result",
            name: "run_tests",
            output: result,
            isError: true,
          });
        }
      }
      pushStep(
        steps,
        {
          action: decision.action,
          reason: decision.reason,
          result,
          status,
        },
        startedAt,
      );
      history.push({ role: "assistant", content: response.content });
      history.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: block.id,
            content: result,
            is_error: status === "error",
          },
        ],
      });
      continue;
    }

    let level = hintLevel;
    if (decision.action === "final") {
      const resolved = resolveHintLevel(hintLevel, decision.hintLevel);
      level = resolved.level;
      hintLevelClamped = resolved.clamped;
    }
    const text =
      decision.action === "final"
        ? decision.answer
        : `Agent failed: ${decision.answer}`;
    history.push({ role: "assistant", content: text });
    pushStep(
      steps,
      {
        action: decision.action,
        reason: decision.reason,
        result: decision.answer,
        status: decision.action === "final" ? "ok" : "error",
      },
      startedAt,
    );
    onEvent?.({ type: "final", text, usage, hintLevel: level });
    return {
      text,
      messages: history,
      steps,
      problem,
      usage,
      hintLevel: level,
      hintLevelClamped,
    };
  }

  const text = "Agent failed: max iterations reached";
  history.push({ role: "assistant", content: text });
  steps.push({
    action: "failed",
    reason: text,
    result: text,
    status: "error",
    durationMs: 0,
  });
  onEvent?.({ type: "final", text, usage, hintLevel });
  return {
    text,
    messages: history,
    steps,
    problem,
    usage,
    hintLevel,
    hintLevelClamped,
  };
};

export const runAgent = async ({
  messages,
  code,
  problem: loadedProblem,
  hintLevel: loadedHintLevel,
  sessionId,
  onEvent,
}: AgentInput): Promise<AgentResult> => {
  const history = [...messages];
  const hintLevel = normalizeHintLevel(loadedHintLevel);

  return propagateAttributes({ sessionId }, () =>
    startActiveObservation("agent-run", async (trace) => {
      trace.update({ input: messages.at(-1) });
      const result = await runLoop({
        history,
        code,
        problem: loadedProblem,
        hintLevel,
        onEvent,
      });
      const { hintLevelClamped, ...agentResult } = result;
      trace.update({
        output: agentResult.text,
        ...(hintLevelClamped
          ? { metadata: { hintLevelClamped: true } }
          : {}),
      });
      return agentResult;
    }),
  );
};
