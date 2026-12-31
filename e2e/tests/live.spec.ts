import {
  armPicker,
  expect,
  openApp,
  PANEL,
  pickAndNote,
  SEND,
  startHelper,
  STATUS,
  STOP,
  test,
} from "../helpers/fixui";

/**
 * The live loop, end to end: an agent runs `fixui live` and blocks on
 * `fixui poll`; a person picks an element, writes a note and presses Send; the
 * poll hands the note over at once; the agent replies, and the page says so;
 * Stop ends the session and `fixui stop` leaves the app exactly as it was.
 */
test("live: Send reaches a waiting poll, the reply reaches the page, Stop ends it cleanly", async ({
  page,
  app,
}) => {
  await startHelper(app, "live");
  await openApp(page, app);

  // Live mode: the panel stays up while picking, and says the agent is waiting.
  await armPicker(page);
  await expect(page.locator(PANEL)).toBeVisible();
  await expect(page.locator(STATUS)).toHaveText("waiting for you");
  await pickAndNote(page, "#buy-btn", "Make the Buy button green");

  // The agent is already blocked on the poll when the human presses Send.
  const send = app.cli("poll", "--timeout", "10000");
  await expect(page.locator(SEND)).toBeEnabled();
  const sentAt = Date.now();
  await page.locator(SEND).click();

  const delivered = await send;
  expect(delivered.at - sentAt).toBeLessThan(2000);
  expect(delivered.json).toMatchObject({ type: "send", entries: [{ note: "Make the Buy button green" }] });
  const batchId = delivered.json.id as string;
  expect(delivered.json.entries[0].selector).toBe("#buy-btn");
  await expect(page.locator(STATUS)).toHaveText("agent working…");

  const replied = await app.cli("reply", batchId, "done");
  expect(replied.json).toMatchObject({ ok: true, fixed: 1, notFixed: 0 });
  await expect(page.locator(STATUS)).toHaveText("✓ done, 1 fixed");

  // Stop: the next poll is told the human ended the session.
  const stop = app.cli("poll", "--timeout", "10000");
  await page.locator(STOP).click();
  const stopped = await stop;
  expect(stopped.json).toMatchObject({ type: "stop" });

  // …and the agent does what the stop event tells it to.
  expect((await app.cli("reply", stopped.json.id as string, "done")).json).toMatchObject({ ok: true });
  expect((await app.cli("stop")).json).toMatchObject({ ok: true, removedFrom: ["index.html"] });
  expect((await app.index()).equals(app.original)).toBe(true);
});
