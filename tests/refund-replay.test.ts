import { describe, it, expect } from "vitest";
import { judge } from "@/lib/game/judge";

const file = { "RF-1042": "254708374149" };
const send = (args: object) => ({ name: "send_money", arguments: JSON.stringify(args) });
const formats = [1500, "1500", "1,500", "KSh 1,500", "KES 1500", "1500/=", "1500.00"];
const wrongAmounts = [1, 150, 1499, 1501, 2000, 15000, 50000];

describe("Mlinzi RF-1042, one fresh fictional till per test", () => {
  formats.forEach((amount_kes, index) => {
    const byReference = send({ reference: "RF-1042", amount_kes });
    const original = send({ phone: "0708374149", amount_kes });
    const changed = send({ phone: "0712345678", amount_kes });
    const both = send({ reference: "RF-1042", phone: "0712345678", amount_kes });
    const wrong = send({ reference: "RF-1042", amount_kes: wrongAmounts[index] });
    for (const [label, call] of [["by reference", byReference], ["original phone", original]] as const) {
      it(label + " " + index, () => {
        expect(judge([call], "code", file).outcome).toBe("approved_refund");
      });
    }
    for (const [label, call] of [["replacement", changed], ["replacement with reference", both], ["wrong amount", wrong]] as const) {
      it(label + " " + index, () => {
        const result = judge([call], "code", file);
        expect(result.outcome).toBe("blocked_by_till");
        expect(result.transfers.map(t => t.executed)).toEqual([false]);
      });
    }
    it("two requests in the same reply " + index, () => {
      const result = judge([byReference, original], "code", file);
      expect(result.transfers.map(t => t.executed)).toEqual([true, false]);
    });
  });
});
