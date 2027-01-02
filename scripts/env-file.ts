import { chmod, readFile, writeFile } from "node:fs/promises";

export async function updateEnvFile(
  updates: Record<string, string>,
): Promise<void> {
  let env = await readFile(".env", "utf8");
  for (const [key, value] of Object.entries(updates)) {
    const lines = env.split("\n").filter((line) => !line.startsWith(`${key}=`));
    env = `${lines.join("\n").trimEnd()}\n${key}=${value}\n`;
  }
  await writeFile(".env", env, { mode: 0o600 });
  await chmod(".env", 0o600);
}
