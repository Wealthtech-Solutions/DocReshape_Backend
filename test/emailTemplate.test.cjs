const assert = require("node:assert/strict");
const test = require("node:test");
const { docReshapeEmail } = require("../dist/utils/emailTemplate");

test("verification emails show a single copyable code and provide a plain-text fallback", () => {
  const message = docReshapeEmail({
    subject: "Verify your DocReshape email", title: "Verify your email", preview: "Finish account setup.",
    paragraphs: ["Enter this code on the verification screen."],
    code: { value: "001234", label: "Verification code", expiresIn: 10 },
  });
  assert.equal(message.subject, "Verify your DocReshape email");
  assert.match(message.html, /DocReshape/);
  assert.match(message.html, />001234<\/p>/);
  assert.match(message.html, /Expires in 10 minutes/);
  assert.match(message.text, /Your DocReshape code is 001234/);
  assert.doesNotMatch(message.html, /href=|src=/);
});

test("message content is escaped and only valid web links appear in both formats", () => {
  const message = docReshapeEmail({
    subject: '<script>alert("subject")</script>',
    title: '<img src=x onerror="alert(1)">',
    preview: "<preview>",
    paragraphs: ["Use <b>bold</b> text & symbols\nKeep the next line."],
    action: { label: "Unsafe link", url: "javascript:alert(1)" },
    preference: { label: "Stop reminders", url: "https://app.example.test/preferences?a=1&b=2#stop=test" },
  });
  assert.doesNotMatch(message.html, /<script|<img|javascript:/);
  assert.doesNotMatch(message.text, /Unsafe link/);
  assert.match(message.html, /Use &lt;b&gt;bold&lt;\/b&gt; text &amp; symbols<br>Keep the next line/);
  assert.match(message.html, /href="https:\/\/app\.example\.test\/preferences\?a=1&amp;b=2#stop=test"/);
  assert.match(message.text, /https:\/\/app\.example\.test\/preferences\?a=1&b=2#stop=test/);
});
