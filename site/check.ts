// 번역 문구가 영어 원문과 같은 구조인지 검사한다. 실행: bun site/check.ts [언어 코드]
import { LOCALES } from "../server/locales";
import en from "./text/en.json";

type Node = string | Node[] | { [key: string]: Node };

const PROTECTED = [
  "runs-on", "openci-2vcpu", "openci-4vcpu", "openci-8vcpu", "ubuntu-latest", ".openci.yml", "command:", ".github/workflows",
  "POST /api/runs", "GITHUB_TOKEN", "Authorization: Bearer", "OpenCI Runners", "GitHub Actions", "GitHub Checks", "JavaScript",
  "Only select repositories", "Self-hosted runners", "Metadata", "UTC", "vCPU", "Node.js", "Python", "macOS", "EVM",
];
const COUNTED = /\{\w+\}|<\/?(?:a|b|code|strong)>/g;
const isPlural = (node: Node): node is { [key: string]: string } => typeof node === "object" && node !== null && !Array.isArray(node) && Object.hasOwn(node, "other");
const marks = (text: string) => (text.match(COUNTED) ?? []).sort().join(" ");

/** 언어가 실제 개수(0~1000)에 쓰는 복수형 종류. */
export const pluralForms = (tag: string) => {
  const rules = new Intl.PluralRules(tag);
  return [...new Set(["other", ...Array.from({ length: 1001 }, (_, n) => rules.select(n))])].sort();
};

export function problems(translated: Node, tag: string, source: Node = en, at = ""): string[] {
  if (typeof source === "string") {
    if (typeof translated !== "string" || !translated.trim()) return [`${at}: 문구가 비어 있음`];
    const found: string[] = [];
    if (marks(source) !== marks(translated)) found.push(`${at}: 자리표시자·태그가 다름 [${marks(source)}] ≠ [${marks(translated)}]`);
    for (const term of PROTECTED) if (source.includes(term) && !translated.includes(term)) found.push(`${at}: 번역하면 안 되는 "${term}" 이 없음`);
    return found;
  }
  if (typeof translated !== "object" || translated === null || Array.isArray(source) !== Array.isArray(translated)) return [`${at}: 형식이 다름`];
  if (isPlural(source)) {
    const want = pluralForms(tag), have = Object.keys(translated).sort();
    if (want.join() !== have.join()) return [`${at}: 복수형이 다름 (필요 ${want.join("·")}, 있음 ${have.join("·")})`];
    return want.flatMap((form) => {
      // 단수형(one)은 영어 원문의 one과, 나머지(few·many·other)는 other와 비교한다.
      // 원문에 one이 없는 모양이면 지금처럼 other와 비교한다(현재 en.json의 복수형은 모두 one과 other를 가진다).
      const expected = form === "one" && Object.hasOwn(source, "one") ? source.one! : source.other!;
      return problems((translated as { [key: string]: Node })[form]!, tag, expected, `${at}.${form}`);
    });
  }
  const from = source as { [key: string]: Node }, to = translated as { [key: string]: Node };
  return [
    ...Object.keys(from).flatMap((key) => (Object.hasOwn(to, key) ? problems(to[key]!, tag, from[key]!, `${at}.${key}`) : [`${at}.${key}: 번역이 빠짐`])),
    ...Object.keys(to).filter((key) => !Object.hasOwn(from, key)).map((key) => `${at}.${key}: 원문에 없는 항목`),
  ];
}

if (import.meta.main) {
  const only = process.argv[2];
  const selected = LOCALES.filter((locale) => !only || locale.code === only);
  if (only && selected.length === 0) {
    console.error(`알 수 없는 언어 코드: ${only} (가능: ${LOCALES.map((locale) => locale.code).join(", ")})`);
    process.exit(2);
  }
  let bad = 0;
  for (const { code, tag } of selected) {
    const found = problems(await Bun.file(new URL(`./text/${code}.json`, import.meta.url)).json(), tag);
    bad += found.length;
    console.log(`${code}: ${found.length ? found.join("\n  ") : "이상 없음"}`);
  }
  process.exit(bad ? 1 : 0);
}
