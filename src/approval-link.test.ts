import { describe, expect, it } from "vitest";
import { approvalsLink, redactApprovalLinks } from "./approval-link.js";

// A secret of the base58 alphabet, as the approvals module makes them.
const SECRET = "zKa9fLm2Qp";
const LINK = `https://robot.example/approvals#${SECRET}`;

describe("approval link", () => {
  it("puts the secret in the fragment of the link", () => {
    expect(approvalsLink("https://robot.example", SECRET)).toBe(LINK);
  });
});

// The owner who answers a notification quotes it, and the quote holds the link
// with the secret. The secret is made of letters and digits, so a pattern that
// reached past the end of it would take the owner's own words with it.
describe("approval link redaction", () => {
  it("removes a whole secret", () => {
    expect(redactApprovalLinks(`Approve: ${LINK}`)).toBe("Approve: https://robot.example/approvals#[removed]");
  });

  it("removes a secret that a channel's quote cut short", () => {
    // The link without its secret, followed by the first characters of it.
    const linkStart = LINK.slice(0, -SECRET.length);
    for (const cut of [1, 5, 9]) {
      expect(redactApprovalLinks(`Approve: ${linkStart}${SECRET.slice(0, cut)}"]`)).toBe(`Approve: ${linkStart}[removed]"]`);
    }
  });

  it("leaves the words that follow the link on the next line", () => {
    const text = `Approve: ${LINK}\nGo ahead and run it`;
    expect(redactApprovalLinks(text)).toBe("Approve: https://robot.example/approvals#[removed]\nGo ahead and run it");
  });

  it("leaves the words that follow the link after a space", () => {
    expect(redactApprovalLinks(`Approve: ${LINK} please approve`)).toBe("Approve: https://robot.example/approvals#[removed] please approve");
  });

  it("leaves a quoted mail line break and the words on the next line", () => {
    const text = `> Approve: ${LINK}\n> Go ahead`;
    expect(redactApprovalLinks(text)).toBe("> Approve: https://robot.example/approvals#[removed]\n> Go ahead");
  });

  it("leaves a link with nothing after the fragment alone", () => {
    expect(redactApprovalLinks("https://robot.example/approvals#")).toBe("https://robot.example/approvals#");
  });
});
