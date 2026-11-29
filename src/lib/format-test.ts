/** Format one test's inputs, e.g. `nums = [2,7,11,15], target = 9`. */
export const formatTest = (args: unknown[], params: string[]) => {
  if (params.length === 0) return JSON.stringify(args);
  return params
    .map((name, index) => `${name} = ${JSON.stringify(args[index])}`)
    .join(", ");
};
