import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { detectProject, passedTests } from "../src/project.ts";
import { countTests } from "../src/run-scope.ts";

const PYTHON_TEST = "import unittest\n\nclass Case(unittest.TestCase):\n    def test_value(self):\n        self.assertEqual(1 + 1, 2)\n";

const hasPython3 = (() => {
  try {
    return Bun.spawnSync(["python3", "--version"], { stdin: "ignore" }).exitCode === 0;
  } catch {
    return false;
  }
})();

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const runDiscovery = (dirs: readonly ("src" | "tests")[]) => runTree(Object.fromEntries(dirs.map((dir) => [`${dir}/test_${dir}.py`, PYTHON_TEST])));

function runTree(tree: Readonly<Record<string, string>>, setup = "") {
  const root = mkdtempSync(join(tmpdir(), "openci-python-discovery-"));
  roots.push(root);
  const files = Object.entries(tree).map(([path, text]) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
    return { path, executable: false };
  });
  const plan = detectProject(files);
  if (plan?.ecosystem !== "python") throw new Error("python project was not detected");
  const args = plan.argv.slice(1).map((value) => value.replaceAll("/work", root));
  const result = Bun.spawnSync(["sh", "-c", `${setup}\nexec "$@"`, "sh", "python3", ...args], { cwd: root, env: process.env, stdin: "ignore" });
  const stdout = result.stdout.toString();
  const log = `${stdout}${result.stderr.toString()}`;
  return { exitCode: result.exitCode, passed: passedTests("python", log), log, stdout };
}

describe("python discovery script", () => {
  test.skipIf(!hasPython3)("discovers src and tests siblings together and runs both tests", () => {
    const run = runDiscovery(["src", "tests"]);
    expect(run.log).toContain("Ran 2 tests");
    expect(run.passed).toBe(2);
    expect(run.exitCode).toBe(0);
  });

  test.skipIf(!hasPython3)("keeps src-only discovery working", () => {
    const run = runDiscovery(["src"]);
    expect(run.log).toContain("Ran 1 test");
    expect(run.passed).toBe(1);
    expect(run.exitCode).toBe(0);
  });

  test.skipIf(!hasPython3)("keeps tests-only discovery working", () => {
    const run = runDiscovery(["tests"]);
    expect(run.log).toContain("Ran 1 test");
    expect(run.passed).toBe(1);
    expect(run.exitCode).toBe(0);
  });
});

describe("python passed count (#496)", () => {
  const skippedClass = "class Db(unittest.TestCase):\n    @classmethod\n    def setUpClass(cls): raise unittest.SkipTest('no db')\n    def test_a(self): pass\n";
  const skippedModule = "import unittest\ndef setUpModule(): raise unittest.SkipTest('no db')\nclass M(unittest.TestCase):\n    def test_a(self): pass\n";
  const subTests = (skipWhen: string): string =>
    `import unittest\nclass Sub(unittest.TestCase):\n    def test_many(self):\n        for i in range(3):\n            with self.subTest(i=i):\n                if ${skipWhen}: self.skipTest('unsupported')\n`;
  const body = (lines: string): string => `import unittest\nclass Case(unittest.TestCase):\n${lines}`;

  test.skipIf(!hasPython3).each<[string, Record<string, string>, number]>([
    ["a pass and a skipped class fixture", { "tests/test_a.py": PYTHON_TEST + skippedClass }, 1],
    ["a pass and a skipped module fixture", { "tests/test_a.py": PYTHON_TEST, "tests/test_b.py": skippedModule }, 1],
    ["a pass and a test whose subTests are all skipped", { "tests/test_a.py": PYTHON_TEST, "tests/test_b.py": subTests("True") }, 1],
    ["a test with one passing and two skipped subTests", { "tests/test_a.py": subTests("i") }, 1],
    ["only a skipped class fixture", { "tests/test_a.py": "import unittest\n" + skippedClass }, 0],
    ["only skipped subTests", { "tests/test_a.py": subTests("True") }, 0],
    ["only a skipped method", { "tests/test_a.py": body("    @unittest.skip('later')\n    def test_x(self): pass\n") }, 0],
    ["a test that skips itself after a passing subTest", { "tests/test_a.py": body("    def test_x(self):\n        with self.subTest(): pass\n        self.skipTest('later')\n") }, 0],
    ["only an expected failure", { "tests/test_a.py": body("    @unittest.expectedFailure\n    def test_x(self): self.fail()\n") }, 0],
    ["no test at all", { "tests/test_a.py": "" }, 0],
    ["a pass that prints a unittest summary", { "tests/test_a.py": body("    def test_x(self): print('Ran 0 tests in 0.000s\\n\\nOK')\n") }, 1],
  ])("%s", (_name, tree, passed) => {
    const run = runTree(tree);
    expect(run.exitCode, run.log).toBe(0);
    expect(run.passed, run.log).toBe(passed);
  });
});

describe("python passed count cannot be forged by test output (#537)", () => {
  const skippedWithFakeMarker = (stream: "stdout" | "stderr"): string =>
    `import atexit, sys, unittest\natexit.register(lambda: print("# openci-python-passed 5", file=sys.${stream}))\nclass Case(unittest.TestCase):\n    @unittest.skip("later")\n    def test_x(self): pass\n`;

  test("countTests uses the last Python count marker instead of adding a forged one", () => {
    expect(countTests("# openci-python-passed 5\n# openci-python-passed 0\n")).toBe(0);
    expect(countTests("# openci-python-passed 1\n# openci-python-passed 2\n")).toBe(2);
  });

  test.skipIf(!hasPython3).each(["stdout", "stderr"] as const)("a skipped-only suite that prints a marker at exit stays at 0 (%s)", (stream) => {
    const run = runTree({ "tests/test_a.py": skippedWithFakeMarker(stream) });
    expect(run.exitCode, run.log).toBe(0);
    expect(run.passed, run.log).toBe(0);
    expect(countTests(run.log), run.log).toBe(1);
    expect(run.log.trimEnd().endsWith("# openci-python-passed 0"), run.log).toBe(true);
    // The sandbox reads stdout and stderr as two pipes, so only output on the count's own pipe surely comes before it.
    expect(run.stdout).toBe("");
  });

  test.skipIf(!hasPython3)("a passing test that closes every descriptor above stderr still passes", () => {
    const source = PYTHON_TEST.replace("import unittest", "import os, unittest").replace("self.assertEqual(1 + 1, 2)", "os.closerange(3, 256)");
    const run = runTree({ "tests/test_a.py": source });
    expect(run.exitCode, run.log).toBe(0);
    expect(run.passed, run.log).toBe(1);
  });

  test.skipIf(!hasPython3)("a passing suite's real count wins over a forged marker", () => {
    const source = PYTHON_TEST.replace("import unittest", 'import atexit, sys, unittest\natexit.register(lambda: print("# openci-python-passed 5"))');
    const run = runTree({ "tests/test_a.py": source });
    expect(run.exitCode, run.log).toBe(0);
    expect(run.passed, run.log).toBe(1);
    expect(countTests(run.log), run.log).toBe(1);
  });

  test.skipIf(!hasPython3)("where no file can be written, a passing test still passes and a skipped one stays at 0", () => {
    // With a file size limit of 0 Python finds no usable temporary directory.
    const passing = runTree({ "tests/test_a.py": PYTHON_TEST }, "ulimit -f 0");
    expect(passing.exitCode, passing.log).toBe(0);
    expect(passing.passed, passing.log).toBe(1);
    expect(runTree({ "tests/test_a.py": skippedWithFakeMarker("stdout") }, "ulimit -f 0").passed).toBe(0);
  });

  test.skipIf(!hasPython3)("same-named files in src and tests also keep the real count last", () => {
    const run = runTree({ "src/test_a.py": skippedWithFakeMarker("stdout"), "tests/test_a.py": skippedWithFakeMarker("stderr") });
    expect(run.exitCode, run.log).toBe(0);
    expect(run.passed, run.log).toBe(0);
    expect(countTests(run.log), run.log).toBe(2);
    expect(run.log.trimEnd().endsWith("# openci-python-passed 0"), run.log).toBe(true);
  });

  test.skipIf(!hasPython3)("a single-directory file that ends its interpreter early fails the run", () => {
    expect(runTree({ "tests/test_a.py": "import os\nos._exit(0)\n" }).exitCode).toBe(1);
  });
});

describe("same test file name in src and tests (#497)", () => {
  const failing = PYTHON_TEST.replace("1 + 1, 2", "1 + 1, 3");
  const skipped = "import unittest\n\n@unittest.skip('later')\nclass Case(unittest.TestCase):\n    def test_value(self): pass\n";

  test.skipIf(!hasPython3).each<[string, Record<string, string>, number, number]>([
    ["both files pass", { "src/test_a.py": PYTHON_TEST, "tests/test_a.py": PYTHON_TEST }, 0, 2],
    ["the src file fails", { "src/test_a.py": failing, "tests/test_a.py": PYTHON_TEST }, 1, 1],
    ["the tests file fails", { "src/test_a.py": PYTHON_TEST, "tests/test_a.py": failing }, 1, 1],
    ["one file is skipped", { "src/test_a.py": skipped, "tests/test_a.py": PYTHON_TEST }, 0, 1],
    ["both files are skipped", { "src/test_a.py": skipped, "tests/test_a.py": skipped }, 0, 0],
    ["tests import a module from src", { "src/mod.py": "V = 7\n", "src/test_a.py": PYTHON_TEST, "tests/test_a.py": PYTHON_TEST.replace("import unittest", "import unittest, mod").replace("1 + 1, 2", "mod.V, 7") }, 0, 2],
  ])("%s", (_name, tree, exitCode, passed) => {
    const run = runTree(tree);
    expect(run.exitCode, run.log).toBe(exitCode);
    expect(run.passed, run.log).toBe(passed);
  });

  test.skipIf(!hasPython3)("a file that ends its interpreter early fails the run", () => {
    expect(runTree({ "src/test_a.py": "import os\nos._exit(0)\n", "tests/test_a.py": PYTHON_TEST }).exitCode).toBe(1);
  });

  test.skipIf(!hasPython3)("the sum is the last line, where a cut log keeps it", () => {
    const run = runTree({ "src/test_a.py": PYTHON_TEST, "tests/test_a.py": skipped });
    expect(run.log.match(/^# openci-python-passed .*$/gm)).toEqual(["# openci-python-passed 1"]);
    expect(run.log.trimEnd().endsWith("# openci-python-passed 1"), run.log).toBe(true);
  });

  test.skipIf(!hasPython3)("differently named files still share one interpreter", () => {
    const shared = "import sys, unittest\n\nclass Case(unittest.TestCase):\n    def test_value(self): self.assertTrue({'test_a', 'test_b'} <= set(sys.modules))\n";
    expect(runTree({ "src/test_a.py": shared, "tests/test_b.py": shared })).toMatchObject({ exitCode: 0, passed: 2 });
  });
});
