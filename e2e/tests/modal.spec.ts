import {
  armPicker,
  BOX,
  CHIP,
  expect,
  NOTE,
  openApp,
  PANEL,
  POP,
  SAVE,
  SEND,
  startHelper,
  test,
  TOAST,
} from "../helpers/fixui";

test.use({ appHtml: "modal.html" });

/**
 * The prototype's hardest-won lesson, in the only environment that can prove it
 * (docs/design.md "Picking mechanics"): a REAL `showModal()` puts the dialog in
 * the browser's top layer and makes everything outside it inert. jsdom has
 * neither a top layer nor inertness, so Task 3's unit tests could only assert
 * that the picker *moves* its UI — whether the moved UI is actually clickable
 * is a question only Chromium can answer.
 */
test("picking inside an open modal: click suppressed, UI interactive, entry saved", async ({
  page,
  app,
}) => {
  await startHelper(app, "open");
  await openApp(page, app);

  await page.locator("#open-modal").click();
  const dialog = page.locator("#modal-dialog");
  await expect(dialog).toBeVisible();
  // Not `dialog[open]` — `:modal` is true only for a real top-layer modal.
  expect(await dialog.evaluate((el) => el.matches(":modal"))).toBe(true);

  // Arming from the chip at all is the re-homing proof: the chip is only
  // clickable if it moved into the dialog's subtree (everything else is inert).
  await armPicker(page);
  await expect(page.locator(PANEL)).toHaveCount(0);

  // The counter runs off the page's own capture-phase listener on `document` —
  // the picker still wins, because it listens on `window`.
  await page.locator(".counter-btn").click();
  await expect(page.locator("#count")).toHaveText("0");

  // The highlight box followed the pointer into the dialog…
  const box = page.locator(BOX);
  await expect(box).toBeVisible();
  expect(await box.evaluate((el) => el.closest("dialog")?.id ?? null)).toBe("modal-dialog");

  // ★ …and the picker's own UI is INTERACTIVE inside the open modal: typing and
  // clicking Save here fail outright if the top-layer/inert handling is wrong.
  await expect(page.locator(POP)).toBeVisible();
  expect(await page.locator(POP).evaluate((el) => el.closest("dialog")?.id ?? null)).toBe(
    "modal-dialog",
  );
  await page.locator(NOTE).fill("The counter button should say 'Add one'");
  await page.locator(SAVE).click();
  await expect(page.locator(TOAST).filter({ hasText: "Saved" })).toBeVisible();

  // What the agent gets: `fixui notes` claims exactly that note.
  const claimed = (await app.cli("notes")).json;
  expect(claimed.entries).toHaveLength(1);
  const [entry] = claimed.entries;
  expect(entry).toMatchObject({ note: "The counter button should say 'Add one'" });

  // The selector resolves to the button inside the dialog, not to some
  // same-looking element outside it.
  const resolved = await page.evaluate((selector) => {
    const el = document.querySelector(selector);
    return el
      ? { dialog: el.closest("dialog")?.id ?? null, className: el.className, tag: el.tagName }
      : null;
  }, entry!.selector as string);
  expect(resolved).toEqual({ dialog: "modal-dialog", className: "counter-btn", tag: "BUTTON" });

  // …and the page never saw the click.
  await expect(page.locator("#count")).toHaveText("0");
});

/**
 * ★ Send from inside an open modal: the panel holding the button has to re-home
 * into the dialog, or the person can see the button and never press it. A real
 * click is the proof — Send ignores synthesized ones.
 */
test("the panel's Send works while a modal is open", async ({ page, app }) => {
  await startHelper(app, "open");
  await openApp(page, app);
  await page.locator("#open-modal").click();
  await expect(page.locator("#modal-dialog")).toBeVisible();

  await armPicker(page);
  await page.locator("#modal-title").click();
  await page.locator(NOTE).fill("Title should be larger");
  await page.locator(SAVE).click();
  await expect(page.locator(TOAST).filter({ hasText: "Saved" })).toBeVisible();

  // Not Escape: that would close the dialog too.
  await page.locator(CHIP).click(); // armed → stand down
  await page.locator(CHIP).click(); // → open the panel
  const panel = page.locator(PANEL);
  await expect(panel).toBeVisible();
  expect(await panel.evaluate((el) => el.closest("dialog")?.id ?? null)).toBe("modal-dialog");

  await page.locator(SEND).click();
  await expect(page.locator(TOAST).filter({ hasText: "saved for /fix ui" })).toBeVisible();
  const status = (await app.cli("status")).json;
  expect(status).toMatchObject({ helper: "up", open: 1 });
});
