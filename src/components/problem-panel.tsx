import type { Problem } from "@/agent/core/run-agent";
import { formatTest } from "@/lib/format-test";

const difficultyClass = (difficulty: string) => {
  if (difficulty === "Easy") return "bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-300";
  if (difficulty === "Medium") return "bg-yellow-100 text-yellow-800 dark:bg-yellow-950 dark:text-yellow-200";
  if (difficulty === "Hard") return "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300";
  return "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300";
};

export function ProblemPanel({ problem }: { problem: Problem }) {
  const tags = problem.tags ?? [];
  const tests = problem.tests ?? [];
  const params = problem.params ?? [];

  return (
    <div className="max-h-[45%] shrink-0 overflow-y-auto border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-medium text-zinc-900 dark:text-zinc-100">{problem.title}</h2>
        {problem.difficulty ? (
          <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${difficultyClass(problem.difficulty)}`}>
            {problem.difficulty}
          </span>
        ) : null}
        {tags.map((tag) => (
          <span
            key={tag}
            className="rounded-full border border-zinc-200 px-2 py-0.5 text-xs text-zinc-500 dark:border-zinc-700 dark:text-zinc-400"
          >
            {tag}
          </span>
        ))}
      </div>
      <details className="mt-2">
        <summary className="cursor-pointer text-sm text-zinc-600 dark:text-zinc-300">Description</summary>
        <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-zinc-800 dark:text-zinc-200">
          {problem.description}
        </p>
      </details>
      {tests.length > 0 ? (
        <div className="mt-3">
          <div className="text-xs font-medium text-zinc-500">Test cases</div>
          <ul className="mt-1 space-y-1">
            {tests.map((test, index) => (
              <li key={index} className="font-mono text-xs text-zinc-700 dark:text-zinc-300">
                {formatTest(test, params)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
