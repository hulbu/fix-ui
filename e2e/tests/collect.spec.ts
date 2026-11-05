import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
  armPicker,
  CHIP,
  expect,
  openApp,
  PANEL,
  pickAndNote,
  SEND,
  startHelper,
  STOP,
  test,
  TOAST,
} from "../helpers/fixui";

/**
 * The collect loop, end to end: `fixui open` with no agent waiting; the person
 * leaves a note and presses Send, which files it for a later `/fix ui`;
 * `fixui notes` hands it to the agent, which replies; Turn off shuts the helper
 * down and takes the picker back out of the app. A page still carrying the
 * loader after that says plainly that fix-ui is off.
 */
test("collect: Send files the note, fixui notes claims it, Turn off removes everything", async ({
  page,
  app,
}) => {
  await startHelper(app, "open");
  // Captured now, while the loader is in it: the page a dev server would keep
  // serving from cache or a stale build after the helper is gone.
  const injected = await app.index();
  expect(injected.toString()).toContain("fix-ui-start");

  await openApp(page, app);
  await armPicker(page);
  await pickAndNote(page, "#tagline", "Tagline should be bolder");

  // Collect mode closed the panel to pick; open it again to Send.
  await page.locator(CHIP).click(); // armed → stand down
  await page.locator(CHIP).click(); // → open the panel
  await expect(page.locator(PANEL)).toBeVisible();
  await expect(page.locator(STOP)).toHaveText("Turn off");
  await page.locator(SEND).click();
  await expect(page.locator(TOAST).filter({ hasText: "saved for /fix ui" })).toBeVisible();

  const claimed = await app.cli("notes");
  expect(claimed.json).toMatchObject({ ok: true, entries: [{ note: "Tagline should be bolder", selector: "#tagline" }] });
  const replied = await app.cli("reply", claimed.json.batchId as string, "done");
  expect(replied.json).toMatchObject({ ok: true, fixed: 1, notFixed: 0 });

  await page.locator(STOP).click();
  // The helper went down and took the injection with it.
  await expect
    .poll(async () => (await app.cli("status")).json)
    .toMatchObject({ helper: "down", injectedFiles: [] });
  expect((await app.index()).equals(app.original)).toBe(true);

  // The stale page: the loader is still there, the helper is not.
  await writeFile(path.join(app.dir, "stale.html"), injected);
  await page.goto(new URL("stale.html", app.url).href);
  await expect(page.getByText("fix-ui is off — run /fix open", { exact: true })).toBeVisible();
  await expect(page.locator(CHIP)).toHaveCount(0);
});
