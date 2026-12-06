import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Knex } from 'knex';
import * as mammoth from 'mammoth';
import { KNEX_CONNECTION } from '@/database/database.module';
import { describeError } from '@/common/utils/log-safe.util';
import { DocumentExtractionService } from './document-extraction.service';
import { WebCrawlService } from './web-crawl.service';

/** Largest file the server will fetch back from storage for a preview or for text extraction. */
const MAX_FETCH_BYTES = 50 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
/** Only files this server uploaded (Cloudinary) are fetched back, never a URL a user typed. */
const STORAGE_HOSTS = new Set(['res.cloudinary.com']);

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export type ResourcePreviewPayload =
  | { kind: 'file'; contentType: string; body: Buffer; fileName: string }
  | { kind: 'html'; html: string };

type ResourceRow = {
  id: string;
  user_id: string;
  type: string;
  title: string;
  file_url: string | null;
  file_name: string | null;
  mime_type: string | null;
  external_url: string | null;
  extracted_content: string | null;
};

/**
 * Reads what is inside a resource: the text the assistant uses when a resource is
 * tagged to a conversation, and the in-app preview shown on the Resources page and
 * from a tagged-resource chip. Previews are served inline through the API so the
 * browser never downloads the file.
 */
@Injectable()
export class ResourceContentService {
  private readonly logger = new Logger(ResourceContentService.name);

  constructor(
    @Inject(KNEX_CONNECTION) private readonly knex: Knex,
    private readonly extraction: DocumentExtractionService,
    private readonly webCrawl: WebCrawlService,
  ) {}

  /** Extracts and stores text for a file that was just uploaded. Never throws. */
  async storeExtractedText(resourceId: string, buffer: Buffer, mimeType: string, fileName: string): Promise<void> {
    if (!this.extraction.isSupported(mimeType)) return;
    try {
      const text = await this.extraction.extract(buffer, mimeType, fileName);
      await this.knex('resources')
        .where('id', resourceId)
        .update({ extracted_content: text, is_processed: true, updated_at: new Date() });
    } catch (err) {
      this.logger.warn(`Text extraction failed for resource ${resourceId}: ${describeError(err)}`);
    }
  }

  /**
   * Makes sure the given resources have extracted text, for resources uploaded before
   * extraction existed or whose extraction failed. Bounded by timeoutMs; never throws.
   */
  async ensureExtracted(resourceIds: string[], timeoutMs = 15_000): Promise<void> {
    if (resourceIds.length === 0) return;
    const rows: ResourceRow[] = await this.knex('resources')
      .whereIn('id', resourceIds)
      .where((qb) => qb.whereNull('extracted_content').orWhere('extracted_content', ''))
      .select('*');
    if (rows.length === 0) return;

    const work = Promise.all(rows.map((row) => this.extractOne(row)));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  private async extractOne(row: ResourceRow): Promise<void> {
    try {
      if (row.type === 'link' && row.external_url) {
        const crawl = await this.webCrawl.extractUrl(row.external_url);
        if (crawl.content) {
          await this.knex('resources').where('id', row.id).update({ extracted_content: crawl.content, is_processed: true });
        }
        return;
      }
      if (!row.file_url || !this.extraction.isSupported(row.mime_type)) return;
      const buffer = await this.fetchStoredFile(row.file_url);
      await this.storeExtractedText(row.id, buffer, row.mime_type!, row.file_name ?? row.title);
    } catch (err) {
      this.logger.warn(`Could not read resource ${row.id}: ${describeError(err)}`);
    }
  }

  /**
   * The preview for one of the user's resources. PDFs, images, audio and video are
   * returned as the file itself (served inline). Word documents are converted to HTML,
   * and every other readable file is shown as its extracted text.
   */
  async getPreview(userId: string, resourceId: string): Promise<ResourcePreviewPayload> {
    const row: ResourceRow | undefined = await this.knex('resources').where({ id: resourceId, user_id: userId }).first();
    if (!row) throw new NotFoundException('Resource not found');
    if (!row.file_url) throw new NotFoundException('This resource has no file to preview');

    const mime = (row.mime_type ?? '').toLowerCase();
    const fileName = row.file_name ?? row.title;
    const buffer = await this.fetchStoredFile(row.file_url);

    if (mime === 'application/pdf' || /^(image|audio|video)\//.test(mime)) {
      return { kind: 'file', contentType: mime, body: buffer, fileName };
    }

    if (mime === DOCX_MIME) {
      const result = await mammoth.convertToHtml({ buffer });
      return { kind: 'html', html: wrapHtml(row.title, result.value) };
    }

    let text = row.extracted_content ?? '';
    if (!text && this.extraction.isSupported(mime)) {
      text = await this.extraction.extract(buffer, mime, fileName).catch(() => '');
      if (text) {
        await this.knex('resources').where('id', row.id).update({ extracted_content: text, is_processed: true }).catch(() => undefined);
      }
    }
    if (!text) {
      return {
        kind: 'html',
        html: wrapHtml(row.title, '<p class="empty">A preview is not available for this file type. You can still download the original.</p>'),
      };
    }
    return { kind: 'html', html: wrapHtml(row.title, `<pre>${escapeHtml(stripExtractionHeading(text, fileName))}</pre>`) };
  }

  /** Fetches a file this server stored. Refuses any URL outside the storage host. */
  async fetchStoredFile(fileUrl: string): Promise<Buffer> {
    const url = new URL(fileUrl);
    if (url.protocol !== 'https:' || !STORAGE_HOSTS.has(url.hostname)) {
      throw new NotFoundException('This file cannot be previewed');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url.toString(), { signal: controller.signal, redirect: 'error' });
      if (!res.ok) throw new Error(`storage responded ${res.status}`);
      const length = Number(res.headers.get('content-length') ?? 0);
      if (length > MAX_FETCH_BYTES) throw new Error('file too large');
      const body = Buffer.from(await res.arrayBuffer());
      if (body.length > MAX_FETCH_BYTES) throw new Error('file too large');
      return body;
    } finally {
      clearTimeout(timer);
    }
  }
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** DocumentExtractionService prefixes "# <file name>"; the preview already shows the title. */
function stripExtractionHeading(text: string, fileName: string): string {
  const heading = `# ${fileName}\n\n`;
  return text.startsWith(heading) ? text.slice(heading.length) : text;
}

/** A self-contained page for a sandboxed iframe: no scripts, no remote assets. */
function wrapHtml(title: string, body: string): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<style>
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#111827;background:#fff;margin:0;padding:24px 28px;line-height:1.6;font-size:15px;word-wrap:break-word}
h1,h2,h3{line-height:1.3}table{border-collapse:collapse;margin:12px 0}td,th{border:1px solid #d1d5db;padding:4px 8px}
img{max-width:100%}pre{white-space:pre-wrap;font-family:inherit;margin:0}.empty{color:#6b7280}
</style></head><body>${body}</body></html>`;
}
