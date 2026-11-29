// src/ui/modals.ts
// The decisions ShadowLink does not take on the user's behalf.
//
// Every module that asks one of these questions already treats a missing answer
// as the safe one: `Bootstrap` stays read-only when the first sync is not
// confirmed, `Deletions` keeps the local copies when no dialog answers, the
// watcher restores a local bulk delete when the confirmation is declined, and an
// unanswered unshare is undone. So every dialog resolves with the safe answer
// when it is dismissed: Escape, the close button, and a modal torn down with the
// workspace all mean no.
//
// `DecisionModal` writes that settlement once, in `onClose`, which every exit
// path goes through. A promise left pending for ever would hang the reconcile
// pass, since `Deletions` awaits it, rather than fail safe.

import { App, Modal, Setting } from 'obsidian';

import type { BootstrapConfirmation, BootstrapDecision } from '../sync/Bootstrap.ts';
import type { BulkChoice, BulkSummary } from '../sync/Deletions.ts';
import type { KeptEntry } from '../sync/KeptFiles.ts';
import type { DeferredAttachment } from '../sync/Reconciler.ts';
import { formatBytes as sizeOf } from './format.ts';

/** Longest list any of these dialogs renders inline before it summarizes. */
const MAX_LISTED = 8;

abstract class DecisionModal<T> extends Modal {
  /** Resolves exactly once, with the safe answer if the user never chose. */
  readonly answer: Promise<T>;

  private settle!: (value: T) => void;
  private answered = false;

  protected constructor(app: App, private readonly safeAnswer: T) {
    super(app);
    this.answer = new Promise<T>((resolve) => { this.settle = resolve; });
  }

  /** Open, and hand back the promise the caller awaits. */
  ask(): Promise<T> {
    this.open();
    return this.answer;
  }

  protected choose(value: T): void {
    if (this.answered) return;
    this.answered = true;
    this.settle(value);
    this.close();
  }

  override onClose(): void {
    this.contentEl.empty();
    // Escape, the close button, and a workspace teardown all land here.
    if (this.answered) return;
    this.answered = true;
    this.settle(this.safeAnswer);
  }

  /** A bulleted sample, with an honest "and N more" rather than a silent truncation. */
  protected listPaths(paths: readonly string[]): void {
    if (paths.length === 0) return;
    const list = this.contentEl.createEl('ul');
    for (const path of paths.slice(0, MAX_LISTED)) list.createEl('li', { text: path });
    if (paths.length > MAX_LISTED) {
      list.createEl('li', { text: `…and ${paths.length - MAX_LISTED} more` });
    }
  }
}

// ============================================================ first sync

/**
 * The first-sync confirmation. Mandatory the first time a device sees a
 * workspace, and skipped afterwards unless there is something new to share.
 *
 * Dismissing it does not mean "start anyway with nothing shared": it means
 * cancel. `Bootstrap` treats a cancelled first sync as a read-only state that a
 * reconnect cannot lift, precisely so a network blip a minute later does not
 * quietly do the thing the user just declined.
 */
class FirstSyncModal extends DecisionModal<BootstrapDecision> {
  private shareLocalFiles = true;

  constructor(app: App, private readonly info: BootstrapConfirmation) {
    super(app, { proceed: false, shareLocalFiles: false });
  }

  override onOpen(): void {
    const { contentEl, titleEl, info } = this;
    titleEl.setText(info.firstSync ? 'ShadowLink — first sync' : 'ShadowLink — new local files');

    contentEl.createEl('p', {
      text: `Shared folder: ${info.shareRoot}`,
    });

    // Counts and byte totals, because "412 files" and "412 files, 3.1 GB" are
    // different decisions, and the second is the one being asked for.
    const summary = contentEl.createEl('ul');
    summary.createEl('li', {
      text: `${info.adopt.size} local file(s) already match this workspace and will be adopted.`,
    });
    summary.createEl('li', {
      text: `${info.downloadNotes.count} note(s) will be downloaded from this workspace.`,
    });
    if (info.downloadNow.count > 0) {
      summary.createEl('li', {
        text: `${info.downloadNow.count} attachment(s) (${sizeOf(info.downloadNow.bytes)}) `
          + 'will be downloaded.',
      });
    }
    if (info.downloadDeferred.count > 0) {
      // The three reasons a download is refused stay one count here, because
      // `Bootstrap.classify` buckets them together and "the file will not arrive
      // yet" is one fact to the person reading this.
      //
      // The remedy is not one thing. "Over the auto-fetch ceiling" and "past this
      // session's budget" are both lifted by the download command; "larger than
      // this device can hold" is not: the cap is tested before an approval is
      // consulted, so that command does nothing for an oversized file.
      summary.createEl('li', {
        text: `${info.downloadDeferred.count} attachment(s) `
          + `(${sizeOf(info.downloadDeferred.bytes)}) will not be downloaded here yet. `
          + 'Use "ShadowLink: Download attachments" for the ones this device can hold; '
          + 'anything larger than its memory limit is listed in the status bar instead.',
      });
    }
    summary.createEl('li', {
      text: `${info.uploadNotes.count} local note(s) can be shared with this workspace.`,
    });
    if (info.uploadAttachments.count > 0) {
      summary.createEl('li', {
        text: `${info.uploadAttachments.count} local attachment(s) `
          + `(${sizeOf(info.uploadAttachments.bytes)}) can be uploaded to this workspace.`,
      });
    }
    if (info.uploadAttachmentsTooLarge.count > 0) {
      // Its own line rather than a footnote on the one above: agreeing to this
      // dialog tombstones each of these files (node dead, binding dropped, path
      // recorded as oversized) and produces one notice per file saying it is not
      // being shared.
      //
      // No remedy is offered because there is none here: the cap is compiled in,
      // no setting raises it, and the file has to be smaller or opened somewhere
      // with more memory.
      summary.createEl('li', {
        text: `${info.uploadAttachmentsTooLarge.count} local attachment(s) `
          + `(${sizeOf(info.uploadAttachmentsTooLarge.bytes)}) are too large for this `
          + 'device to handle and will not be shared. They stay exactly where they are.',
      });
    }
    if (info.pending.length > 0) {
      summary.createEl('li', {
        text: `${info.pending.length} file(s) are waiting for their author to upload them, `
          + 'and will not be created here yet.',
      });
    }

    if (info.upload.length > 0) {
      contentEl.createEl('p', { text: 'Local files that would be shared:' });
      this.listPaths(info.upload);

      // The second sentence names the command so it can be acted on: an escape
      // hatch nobody can find is the same as none.
      new Setting(contentEl)
        .setName('Share my local files with this workspace')
        .setDesc(
          'Uncheck to keep them on this device only. The command '
          + '"ShadowLink: Resolve kept files" lists them again and can share them later.',
        )
        .addToggle((t) => t.setValue(true).onChange((v) => { this.shareLocalFiles = v; }));
    }

    new Setting(contentEl)
      .addButton((b) => b
        .setButtonText('Cancel')
        .setCta()
        .onClick(() => { this.choose({ proceed: false, shareLocalFiles: false }); }))
      .addButton((b) => b
        .setButtonText('Start syncing')
        .onClick(() => {
          this.choose({ proceed: true, shareLocalFiles: this.shareLocalFiles });
        }));
  }
}

export function confirmFirstSync(
  app: App,
  info: BootstrapConfirmation,
): Promise<BootstrapDecision> {
  return new FirstSyncModal(app, info).ask();
}

// ============================================================ remote bulk delete

/**
 * The aggregated remote-delete dialog. The default action is keep, and so is
 * every way of not answering.
 */
class BulkDeleteModal extends DecisionModal<BulkChoice> {
  constructor(app: App, private readonly summary: BulkSummary) {
    super(app, 'keep');
  }

  override onOpen(): void {
    const { contentEl, titleEl, summary } = this;
    titleEl.setText('ShadowLink — a lot of files were deleted');

    const who = summary.deletedBy.length > 0 ? summary.deletedBy.join(', ') : 'someone';
    // The size is named only when there is one: a batch of notes carries no bytes
    // in the tree, and "(0 KB)" would be a claim about the files rather than about
    // what this dialog knows.
    const how = summary.bytes > 0
      ? `${summary.count} file(s) (${sizeOf(summary.bytes)})`
      : `${summary.count} file(s)`;
    contentEl.createEl('p', {
      text: `${how} in the shared folder were deleted by ${who}. `
        + 'ShadowLink has not touched your copies yet.',
    });
    this.listPaths(summary.samplePaths);
    contentEl.createEl('p', {
      text: 'Deleting moves them to this vault\'s .trash, where Settings → Files → '
        + 'Deleted files can restore them.',
      cls: 'setting-item-description',
    });

    new Setting(contentEl)
      .addButton((b) => b
        .setButtonText('Keep my copies')
        .setCta()
        .onClick(() => { this.choose('keep'); }))
      .addButton((b) => b
        .setButtonText('Delete them here too')
        .setWarning()
        .onClick(() => { this.choose('apply'); }));
  }
}

export function confirmBulkDelete(app: App, summary: BulkSummary): Promise<BulkChoice> {
  return new BulkDeleteModal(app, summary).ask();
}

// ============================================================ local bulk delete

/**
 * The local bulk-delete gate: a `git checkout`, a Syncthing conflict resolution
 * or a Dropbox mass delete arrives here as hundreds of `delete` events.
 *
 * The default action is cancel. Declining writes nothing to the tree, so the tree
 * still says the files should exist and the next reconcile puts them back, which
 * is the correct outcome for an external tool having removed them.
 */
class LocalBulkDeleteModal extends DecisionModal<boolean> {
  constructor(app: App, private readonly count: number) {
    super(app, false);
  }

  override onOpen(): void {
    const { contentEl, titleEl, count } = this;
    titleEl.setText('ShadowLink — delete these for everyone?');
    contentEl.createEl('p', {
      text: `${count} item(s) were just removed from the shared folder on this device. `
        + 'Should ShadowLink delete them for everyone in the workspace?',
    });
    contentEl.createEl('p', {
      text: 'If this was an external tool (a git checkout, a sync client), choose Cancel — '
        + 'ShadowLink will restore them here instead.',
      cls: 'setting-item-description',
    });

    new Setting(contentEl)
      .addButton((b) => b
        .setButtonText('Cancel')
        .setCta()
        .onClick(() => { this.choose(false); }))
      .addButton((b) => b
        .setButtonText('Delete for everyone')
        .setWarning()
        .onClick(() => { this.choose(true); }));
  }
}

export function confirmLocalBulkDelete(app: App, count: number): Promise<boolean> {
  return new LocalBulkDeleteModal(app, count).ask();
}

// ============================================================ unshare

/**
 * Dragging something out of the shared folder. The default action is undo: the
 * file comes back where it was, and nobody else loses anything.
 */
class UnshareModal extends DecisionModal<'unshare' | 'undo'> {
  constructor(app: App, private readonly rootPath: string, private readonly count: number) {
    super(app, 'undo');
  }

  override onOpen(): void {
    const { contentEl, titleEl, rootPath, count } = this;
    titleEl.setText('ShadowLink — stop sharing?');
    contentEl.createEl('p', {
      text: `"${rootPath}" was moved out of the shared folder`
        + (count > 1 ? `, along with ${count - 1} other item(s).` : '.'),
    });
    contentEl.createEl('p', {
      text: 'Stop sharing removes it for everyone in the workspace. '
        + 'Move it back keeps it shared and returns it to where it was.',
      cls: 'setting-item-description',
    });

    new Setting(contentEl)
      .addButton((b) => b
        .setButtonText('Move it back')
        .setCta()
        .onClick(() => { this.choose('undo'); }))
      .addButton((b) => b
        .setButtonText('Stop sharing')
        .setWarning()
        .onClick(() => { this.choose('unshare'); }));
  }
}

export function confirmUnshare(
  app: App,
  rootPath: string,
  count: number,
): Promise<'unshare' | 'undo'> {
  return new UnshareModal(app, rootPath, count).ask();
}

// ============================================================ kept files

/**
 * The escape hatch: everything this device is refusing to share, with a checkbox
 * each. This is where a decision taken in one of the other dialogs is taken back.
 *
 * Nothing is pre-selected and dismissing shares nothing, because every entry here
 * is a file the user already chose to keep: the burden is on the new decision,
 * not on the old one. `KeptFiles.share` is what acts on the answer; this dialog
 * only collects it.
 */
class KeptFilesModal extends DecisionModal<KeptEntry[]> {
  private readonly selected = new Set<string>();

  constructor(app: App, private readonly entries: readonly KeptEntry[]) {
    super(app, []);
  }

  override onOpen(): void {
    const { contentEl, titleEl, entries } = this;
    titleEl.setText('ShadowLink — files you chose to keep');

    contentEl.createEl('p', {
      text: `${entries.length} item(s) on this device are deliberately not shared: `
        + 'local files you kept back on first sync, and files a peer deleted whose '
        + 'copies you kept. Tick the ones to share with the workspace now.',
    });

    for (const entry of entries) {
      new Setting(contentEl)
        .setName(entry.label)
        .setDesc(entry.detail)
        .addToggle((t) => t
          .setValue(false)
          .onChange((v) => {
            if (v) this.selected.add(entry.key);
            else this.selected.delete(entry.key);
          }));
    }

    new Setting(contentEl)
      .addButton((b) => b
        .setButtonText('Keep them all')
        .setCta()
        .onClick(() => { this.choose([]); }))
      .addButton((b) => b
        .setButtonText('Share these')
        .onClick(() => {
          this.choose(this.entries.filter((e) => this.selected.has(e.key)));
        }));
  }
}

export function chooseKeptFiles(
  app: App,
  entries: readonly KeptEntry[],
): Promise<KeptEntry[]> {
  return new KeptFilesModal(app, entries).ask();
}

// ============================================================ deferred attachments

/**
 * Everything this device decided not to download, with a Download for each.
 *
 * Its safe answer is download nothing: the state it shows, a file in the
 * workspace that is not on this disk, costs the user nothing to stay in, and
 * every entry in it is a size somebody may not want to spend.
 *
 * The sizes are the point of listing them. "12 attachments are not downloaded"
 * is a fact; "12 attachments, 340 MB, here they are" is a decision.
 */
class DeferredAttachmentsModal extends DecisionModal<string[]> {
  private readonly selected = new Set<string>();

  constructor(app: App, private readonly entries: readonly DeferredAttachment[]) {
    super(app, []);
  }

  override onOpen(): void {
    const { contentEl, titleEl, entries } = this;
    titleEl.setText('ShadowLink — attachments not downloaded');

    const total = entries.reduce((sum, e) => sum + e.bytes, 0);
    contentEl.createEl('p', {
      text: `${entries.length} attachment(s) (${sizeOf(total)}) are in this workspace but not `
        + 'on this device. They still belong to the shared folder — nothing is missing '
        + 'for anybody else, and nothing has been deleted.',
    });

    for (const entry of entries) {
      new Setting(contentEl)
        .setName(entry.path)
        .setDesc(sizeOf(entry.bytes))
        .addToggle((t) => t
          .setValue(false)
          .onChange((v) => {
            if (v) this.selected.add(entry.id);
            else this.selected.delete(entry.id);
          }));
    }

    new Setting(contentEl)
      .addButton((b) => b
        .setButtonText('Not now')
        .setCta()
        .onClick(() => { this.choose([]); }))
      .addButton((b) => b
        .setButtonText('Download selected')
        .onClick(() => { this.choose([...this.selected]); }));
  }
}

export function chooseAttachments(
  app: App,
  entries: readonly DeferredAttachment[],
): Promise<string[]> {
  return new DeferredAttachmentsModal(app, entries).ask();
}

// ============================================================ attachment folder

/**
 * The attachment-folder warning.
 *
 * ShadowLink shares one folder, but Obsidian's "Default location for new
 * attachments" is vault-global and defaults to the vault root, so the first image
 * a user drags into a shared note lands outside the share and `![[diagram.png]]`
 * resolves to a file no peer will see.
 *
 * It names the exact setting and the value to choose, because "check your
 * attachment settings" is advice nobody can act on. The safe answer is keep
 * warning: this dialog asks permission for nothing, showing it again costs a
 * click, and hiding it leaves a feature that silently does not work.
 */
class AttachmentFolderModal extends DecisionModal<'dismiss' | 'later'> {
  constructor(
    app: App,
    private readonly shareRoot: string,
    private readonly folder: string,
  ) {
    super(app, 'later');
  }

  override onOpen(): void {
    const { contentEl, titleEl, shareRoot, folder } = this;
    titleEl.setText('ShadowLink — new attachments would not be shared');

    const where = folder.trim() === '' || folder.trim() === '/'
      ? 'the vault root'
      : `"${folder}"`;
    contentEl.createEl('p', {
      text: `Obsidian saves new attachments to ${where}, which is outside the shared `
        + `folder "${shareRoot}". Images and PDFs you add to a shared note will stay on `
        + 'this device, and everybody else will see a broken embed.',
    });
    contentEl.createEl('p', {
      text: 'Fix it in Settings → Files and links → "Default location for new '
        + 'attachments". Choose "Same folder as current file", or a folder inside '
        + `"${shareRoot}".`,
    });
    contentEl.createEl('p', {
      text: 'Attachments already inside the shared folder sync normally either way; '
        + 'this is only about where new ones are created.',
      cls: 'setting-item-description',
    });

    new Setting(contentEl)
      .addButton((b) => b
        .setButtonText('I\'ll fix the setting')
        .setCta()
        .onClick(() => { this.choose('later'); }))
      .addButton((b) => b
        .setButtonText('Don\'t warn me again')
        .onClick(() => { this.choose('dismiss'); }));
  }
}

export function warnAttachmentFolder(
  app: App,
  shareRoot: string,
  folder: string,
): Promise<'dismiss' | 'later'> {
  return new AttachmentFolderModal(app, shareRoot, folder).ask();
}
