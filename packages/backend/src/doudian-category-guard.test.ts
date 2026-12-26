import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

type GuardStep = {
  goal: string;
  action: { params: { code: string[] } };
  verify: { evalCheck: { code: string[] } };
};
type NetRequest = { rq: string };

const book = JSON.parse(
  readFileSync(new URL("../../../resource/playbooks/doudian-publish-canonical.json", import.meta.url), "utf8")
) as { steps: Array<Record<string, unknown>> };
const PRODUCT = {
  category: {
    doudianLeafId: 1000001522,
    doudianPath: ["玩具", "角色扮演玩具", "过家家玩具"],
  },
};
const guards = book.steps.filter((step) =>
  String(step.goal ?? "").startsWith("校验页面实际类目")
) as unknown as GuardStep[];
const codeFor = (stage: string): string[] => {
  const step = guards.find((s) => s.action.params.code.join("\n").includes(`const STAGE = '${stage}'`));
  assert.ok(step, `missing guard for ${stage}`);
  return step.action.params.code;
};

function harness({ domPath = "", requests = [] }: { domPath?: string; requests?: NetRequest[] } = {}) {
  const selected = domPath
    ? [{ innerText: domPath, textContent: domPath, getBoundingClientRect: () => ({ width: 10, height: 10 }) }]
    : [];
  const context = {
    bcpDeadline: Date.now() + 60_000,
    bcpWait: { until: async (fn: () => unknown) => fn() },
    bcpDom: { visible: () => true },
    document: {
      body: { innerText: domPath ? `商品类目\n${domPath}\n修改` : "商品类目\n" },
      querySelectorAll(selector: string) {
        if (selector.includes("selectedCategory")) return selected;
        return [];
      },
    },
    window: { __bcpNet: requests },
  };
  return (code: string[]) => {
    const filled = code
      .join("\n")
      .replaceAll("{{product}}", JSON.stringify(PRODUCT));
    return runInNewContext(filled, context);
  };
}

test("publish book contains the two category guards before attribute fill and before submit", () => {
  assert.equal(guards.length, 2);
  assert.deepEqual(
    guards.map((step) => step.goal.match(/校验页面实际类目（([^）]+)）/)?.[1]),
    ["填属性前", "提交前"]
  );
  const fillIndex = book.steps.findIndex((step) =>
    String(step.goal ?? "").startsWith("在【第一页】先填一遍类目属性")
  );
  const checkIndex = book.steps.findIndex((step) =>
    String(step.goal ?? "").startsWith("提交前运行抖店的填写检查")
  );
  const firstGuard = book.steps.indexOf(guards[0] as unknown as Record<string, unknown>);
  const secondGuard = book.steps.indexOf(guards[1] as unknown as Record<string, unknown>);
  assert.ok(firstGuard > 0 && firstGuard < fillIndex);
  assert.ok(secondGuard > fillIndex && secondGuard < checkIndex);
});

for (const stage of ["before_fill", "before_submit"]) {
  test(`category guard ${stage}: matching DOM path passes, mismatch stops`, async () => {
    const code = codeFor(stage);
    const step = guards.find((s) => s.action.params.code === code)!;
    assert.equal(step.verify.evalCheck.code.join("\n").includes(stage), true);
    const ok = await harness({ domPath: "玩具 > 角色扮演玩具 > 过家家玩具" })(code);
    assert.equal(ok.ok, true);
    assert.equal(ok.how, "dom");

    const badRun = harness({ domPath: "玩具 > 角色扮演玩具 > 情景扮演套装" });
    await assert.rejects(
      () => badRun(code),
      /页面实际类目与预处理类目不一致[\s\S]*1000001522[\s\S]*情景扮演套装/
    );
  });

  test(`category guard ${stage}: network category_id is used when DOM path is absent`, async () => {
    const code = codeFor(stage);
    const matching = harness({
      requests: [{ rq: JSON.stringify({ context: { category_id: "1000001522" } }) }],
    });
    const ok = await matching(code);
    assert.equal(ok.ok, true);
    assert.equal(ok.how, "network");

    const mismatch = harness({
      requests: [{ rq: JSON.stringify({ context: { category_id: "1000001525" } }) }],
    });
    await assert.rejects(
      () => mismatch(code),
      /页面实际类目与预处理类目不一致[\s\S]*1000001525/
    );
  });

  test(`category guard ${stage}: DOM and network are both checked before submit`, async () => {
    const code = codeFor(stage);
    const mixed = harness({
      domPath: "玩具 > 角色扮演玩具 > 过家家玩具",
      requests: [{ rq: JSON.stringify({ context: { category_id: "1000001525" } }) }],
    });
    if (stage === "before_submit") {
      await assert.rejects(
        () => mixed(code),
        /页面实际类目与预处理类目不一致[\s\S]*1000001525/
      );
    } else {
      const ok = await mixed(code);
      assert.equal(ok.ok, true);
      assert.equal(ok.how, "dom");
    }
  });
}

test("category guard fails closed when neither DOM nor network category is readable", async () => {
  await assert.rejects(
    () => harness({ requests: [] })(codeFor("before_fill")),
    /无法校验页面实际类目/
  );
});
