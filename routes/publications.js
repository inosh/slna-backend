// routes/publications.js
// Research & Publications: research papers, SLNA Journal issues, newsletters,
// annual reports and guidelines (e.g. abstract submission guidelines)
// (one "publications" table, see db/migrate-publications.js).
//
// Public (published items only):
//   GET  /api/publications?type=journal        newest first
//   GET  /api/publications/:id
//   GET  /api/publications/:id/files/:kind     a guideline attachment (download): kind = template | declaration
//   GET  /api/publications/:id/pack            a guideline's submission pack: the PDF and its attachments as one ZIP
//   GET  /api/publications/:id/file            the PDF, streamed from R2
//        (?download=1 to save it). Streamed through the API so the page-turning
//        reader (PDF.js) can read it without any CORS setup on the R2 bucket.
// Admin (requireAuth):
//   GET    /api/publications/admin/list?type=   every item, drafts included
//   POST   /api/publications                    multipart: fields + pdf, cover
//   PUT    /api/publications/:id                a new pdf/cover/attachment replaces the old;
//                                               remove_cover / remove_pdf / remove_template / remove_declaration = true
//   DELETE /api/publications/:id                deletes the row and its files

const express = require('express');
const archiver = require('archiver');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');
const { uploadPublicationFiles } = require('../middleware/upload');
const { getPublicObject, deletePublicObject, isNotFoundError } = require('../lib/r2');

const router = express.Router();

const TYPES = {
  research: 'Research Publication',
  journal: 'SLNA Journal issue',
  newsletter: 'Newsletter',
  annual_report: 'Annual Report',
  guideline: 'Guideline',
};
const RESEARCH_TYPES = ['Original Research', 'Case Study', 'Systematic Review', 'Literature Review', 'Community Health Report', 'Other'];

// Why SLNA may publish a research paper on its site (required for research).
// Papers published elsewhere belong to their publisher: SLNA hosts the PDF
// only if the paper is open access or the publisher gave written permission;
// otherwise it lists the paper and links to it.
const RIGHTS = {
  slna_original: 'Original work submitted to SLNA',
  open_access: 'Published elsewhere, open access',
  permission: 'Published elsewhere, with permission',
  link_only: 'Published elsewhere, link only',
};

// Optional Word attachments of a guideline (columns <kind>_url / _name / _size),
// shown with it on the Research Publications page and included in its ZIP pack.
const ATTACHMENTS = {
  template: { label: 'Word template', fallbackName: 'Abstract template.docx' },
  declaration: { label: 'Declaration form', fallbackName: 'Declaration form.docx' },
};
const WORD_TYPES = {
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
const safeFileName = (name) => String(name).replace(/[^\w.\- ()]/g, '_');

// Research papers: a short summary of at most 100 words. The formatted
// abstract itself (300 words, per SLNA's guidelines) is in the PDF.
const SUMMARY_MAX_WORDS = 100;
const wordCount = (text) => (String(text || '').trim().match(/\S+/g) || []).length;

function badRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

const clean = (value) => (value === undefined || value === null ? '' : String(value).trim());
const keyOf = (url) => (url && url.startsWith('/uploads/') ? url.slice('/uploads/'.length) : null);
const uploaded = (req, field) => (req.files && req.files[field] ? req.files[field][0] : null);

function removeFile(url) {
  const key = keyOf(url);
  if (key) deletePublicObject(key).catch((err) => console.warn(`[publications] could not delete ${key}: ${err.message}`));
}

// Files uploaded for a request that then failed validation.
function discardUploads(req) {
  ['pdf', 'cover', ...Object.keys(ATTACHMENTS)].forEach((field) => {
    const file = uploaded(req, field);
    if (file) removeFile(`/uploads/${file.key}`);
  });
}

function toJson(row) {
  const dateOnly = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : d);
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    issueLabel: row.issue_label,
    publishedOn: dateOnly(row.published_on),
    description: row.description,
    authors: row.authors,
    researchType: row.research_type,
    keywords: row.keywords,
    publishedIn: row.published_in,
    externalUrl: row.external_url,
    rightsBasis: row.rights_basis,
    hasPdf: Boolean(row.pdf_url),
    pdfName: row.pdf_name,
    pdfSize: row.pdf_size,
    // Relative to the API: /api/publications/:id/file
    fileUrl: row.pdf_url ? `/publications/${row.id}/file` : null,
    coverUrl: row.cover_url,
    // Guideline attachments: { template: { name, size, url } | null, declaration: ... }
    // (url relative to the API: /api/publications/:id/files/<kind>).
    attachments: Object.fromEntries(Object.keys(ATTACHMENTS).map((kind) => [kind, row[`${kind}_url`]
      ? { label: ATTACHMENTS[kind].label, name: row[`${kind}_name`], size: row[`${kind}_size`], url: `/publications/${row.id}/files/${kind}` }
      : null])),
    // The whole submission pack as one ZIP (guidelines with attachments).
    packUrl: row.pdf_url && Object.keys(ATTACHMENTS).some((kind) => row[`${kind}_url`]) ? `/publications/${row.id}/pack` : null,
    isPublished: row.is_published,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseId(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw badRequest('Invalid publication id.');
  return id;
}

// Validates the form fields for a type -> column values.
function readFields(body, type) {
  const text = (field, label, max, required) => {
    const v = clean(body[field]);
    if (required && !v) throw badRequest(`${label} is required.`);
    if (v.length > max) throw badRequest(`${label} must be ${max} characters or fewer.`);
    return v || null;
  };

  const values = {
    title: text('title', 'Title', 300, true),
    description: text('description', type === 'research' ? 'Summary' : 'Description', 5000, false),
    issue_label: null,
    authors: null,
    research_type: null,
    keywords: null,
    published_in: null,
    external_url: null,
    rights_basis: null,
  };

  const date = clean(body.published_on);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(`${date}T00:00:00Z`).getTime())) {
    throw badRequest('Please enter a valid publication date.');
  }
  values.published_on = date;

  if (type === 'journal') values.issue_label = text('issue_label', 'Volume / issue', 120, false);
  if (type === 'newsletter') values.issue_label = text('issue_label', 'Issue', 120, false);
  if (type === 'annual_report') values.issue_label = text('issue_label', 'Report year', 120, true);
  if (type === 'guideline') values.issue_label = text('issue_label', 'Version', 120, false);

  if (type === 'research') {
    values.authors = text('authors', 'Authors', 500, true);
    values.research_type = text('research_type', 'Type of paper', 60, false);
    if (values.research_type && !RESEARCH_TYPES.includes(values.research_type)) {
      throw badRequest('Please choose a type of paper from the list.');
    }
    values.keywords = text('keywords', 'Keywords', 300, false);
    values.published_in = text('published_in', 'Published in', 200, false);
    values.external_url = text('external_url', 'DOI or link', 500, false);
    if (values.external_url && !/^https?:\/\/\S+$/i.test(values.external_url)) {
      throw badRequest('The DOI or link must be a full web address starting with https://');
    }

    const words = wordCount(values.description);
    if (words > SUMMARY_MAX_WORDS) {
      throw badRequest(`The summary must be ${SUMMARY_MAX_WORDS} words or fewer (it has ${words}).`);
    }

    values.rights_basis = clean(body.rights_basis);
    if (!RIGHTS[values.rights_basis]) throw badRequest('Please choose the publishing rights for this paper.');
    if (values.rights_basis !== 'slna_original' && !values.external_url) {
      throw badRequest('A paper published elsewhere needs its DOI or link, so readers can find the original.');
    }
  }

  values.is_published = clean(body.is_published) !== 'false';
  return values;
}

// ---------- Public ----------

router.get('/', async (req, res, next) => {
  try {
    const type = clean(req.query.type);
    if (type && !TYPES[type]) throw badRequest('Unknown publication type.');
    const rows = (await pool.query(
      `SELECT * FROM publications
        WHERE is_published AND ($1 = '' OR type = $1)
        ORDER BY published_on DESC, id DESC`,
      [type]
    )).rows;
    res.json({ success: true, publications: rows.map(toJson) });
  } catch (err) {
    next(err);
  }
});

// Admin list (before /:id so "admin" isn't read as an id).
router.get('/admin/list', requireAuth, async (req, res, next) => {
  try {
    const type = clean(req.query.type);
    if (type && !TYPES[type]) throw badRequest('Unknown publication type.');
    const rows = (await pool.query(
      `SELECT * FROM publications WHERE ($1 = '' OR type = $1) ORDER BY published_on DESC, id DESC`,
      [type]
    )).rows;
    const counts = (await pool.query('SELECT type, count(*)::int AS n FROM publications GROUP BY type')).rows;
    res.json({
      success: true,
      // Admins also get the stored file path, so drafts (not served by
      // /:id/file) can be opened from the list.
      publications: rows.map((row) => ({
        ...toJson(row),
        pdfPath: row.pdf_url,
        attachmentPaths: Object.fromEntries(Object.keys(ATTACHMENTS).map((kind) => [kind, row[`${kind}_url`]])),
      })),
      counts: Object.fromEntries(Object.keys(TYPES).map((t) => [t, (counts.find((c) => c.type === t) || {}).n || 0])),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const row = (await pool.query('SELECT * FROM publications WHERE id = $1 AND is_published', [parseId(req.params.id)])).rows[0];
    if (!row) return res.status(404).json({ success: false, message: 'Publication not found.' });
    res.json({ success: true, publication: toJson(row) });
  } catch (err) {
    next(err);
  }
});

router.get('/:id/files/:kind', async (req, res, next) => {
  try {
    const kind = req.params.kind;
    if (!ATTACHMENTS[kind]) return res.status(404).json({ success: false, message: 'File not found.' });
    const row = (await pool.query('SELECT * FROM publications WHERE id = $1 AND is_published', [parseId(req.params.id)])).rows[0];
    const key = row && keyOf(row[`${kind}_url`]);
    if (!key) return res.status(404).json({ success: false, message: `This guideline has no ${ATTACHMENTS[kind].label.toLowerCase()}.` });

    let object;
    try {
      object = await getPublicObject(key);
    } catch (err) {
      if (isNotFoundError(err)) return res.status(404).json({ success: false, message: 'The file could not be found.' });
      throw err;
    }

    const name = safeFileName(row[`${kind}_name`] || ATTACHMENTS[kind].fallbackName);
    res.setHeader('Content-Type', /\.doc$/i.test(name) ? WORD_TYPES.doc : WORD_TYPES.docx);
    if (object.ContentLength) res.setHeader('Content-Length', object.ContentLength);
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    object.Body.on('error', next);
    object.Body.pipe(res);
  } catch (err) {
    next(err);
  }
});

// Submission pack: the guideline PDF and its Word attachments in one ZIP.
router.get('/:id/pack', async (req, res, next) => {
  try {
    const row = (await pool.query('SELECT * FROM publications WHERE id = $1 AND is_published', [parseId(req.params.id)])).rows[0];
    const files = [];
    if (row && keyOf(row.pdf_url)) files.push({ key: keyOf(row.pdf_url), name: safeFileName(row.pdf_name || `${row.title}.pdf`) });
    Object.keys(ATTACHMENTS).forEach((kind) => {
      if (row && keyOf(row[`${kind}_url`])) {
        files.push({ key: keyOf(row[`${kind}_url`]), name: safeFileName(row[`${kind}_name`] || ATTACHMENTS[kind].fallbackName) });
      }
    });
    if (files.length < 2) return res.status(404).json({ success: false, message: 'This guideline has no submission pack.' });

    // Fetch every file first, so a missing one gives a clear error instead of a broken ZIP.
    const objects = [];
    for (const f of files) {
      try {
        objects.push({ ...f, object: await getPublicObject(f.key) });
      } catch (err) {
        if (isNotFoundError(err)) return res.status(404).json({ success: false, message: 'A file in this pack could not be found.' });
        throw err;
      }
    }

    const zipName = safeFileName(`SLNA ${row.title.replace(/^SLNA\s+/i, '')}`.slice(0, 120)) + ' - submission pack.zip';
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${zipName}"`);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    const zip = archiver('zip', { zlib: { level: 6 } });
    zip.on('error', next);
    zip.pipe(res);
    objects.forEach((o) => zip.append(o.object.Body, { name: o.name }));
    await zip.finalize();
  } catch (err) {
    next(err);
  }
});

router.get('/:id/file', async (req, res, next) => {
  try {
    const row = (await pool.query('SELECT * FROM publications WHERE id = $1 AND is_published', [parseId(req.params.id)])).rows[0];
    const key = row && keyOf(row.pdf_url);
    if (!key) return res.status(404).json({ success: false, message: 'This publication has no PDF.' });

    let object;
    try {
      object = await getPublicObject(key);
    } catch (err) {
      if (isNotFoundError(err)) return res.status(404).json({ success: false, message: 'The PDF could not be found.' });
      throw err;
    }

    const name = (row.pdf_name || `${row.title}.pdf`).replace(/[^\w.\- ()]/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    if (object.ContentLength) res.setHeader('Content-Length', object.ContentLength);
    res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${name}"`);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    object.Body.on('error', next);
    object.Body.pipe(res);
  } catch (err) {
    next(err);
  }
});

// ---------- Admin ----------

async function save(req, res, next, existing) {
  try {
    const type = existing ? existing.type : clean(req.body.type);
    if (!TYPES[type]) throw badRequest('Please choose a publication type.');

    const values = readFields(req.body, type);
    const pdf = uploaded(req, 'pdf');
    const cover = uploaded(req, 'cover');
    const oldFiles = [];

    if (pdf) {
      values.pdf_url = `/uploads/${pdf.key}`;
      values.pdf_name = pdf.originalname.slice(0, 255);
      values.pdf_size = pdf.size || null;
      if (existing && existing.pdf_url) oldFiles.push(existing.pdf_url);
    } else if (existing && type === 'research' && clean(req.body.remove_pdf) === 'true') {
      values.pdf_url = null;
      values.pdf_name = null;
      values.pdf_size = null;
      if (existing.pdf_url) oldFiles.push(existing.pdf_url);
    }

    Object.keys(ATTACHMENTS).forEach((kind) => {
      const file = uploaded(req, kind);
      if (file && type !== 'guideline') throw badRequest(`Only guidelines can have a ${ATTACHMENTS[kind].label.toLowerCase()}.`);
      if (file) {
        values[`${kind}_url`] = `/uploads/${file.key}`;
        values[`${kind}_name`] = file.originalname.slice(0, 255);
        values[`${kind}_size`] = file.size || null;
        if (existing && existing[`${kind}_url`]) oldFiles.push(existing[`${kind}_url`]);
      } else if (existing && clean(req.body[`remove_${kind}`]) === 'true') {
        values[`${kind}_url`] = null;
        values[`${kind}_name`] = null;
        values[`${kind}_size`] = null;
        if (existing[`${kind}_url`]) oldFiles.push(existing[`${kind}_url`]);
      }
    });

    if (cover) {
      values.cover_url = `/uploads/${cover.key}`;
      if (existing && existing.cover_url) oldFiles.push(existing.cover_url);
    } else if (existing && clean(req.body.remove_cover) === 'true') {
      values.cover_url = null;
      if (existing.cover_url) oldFiles.push(existing.cover_url);
    }

    if (type === 'research' && values.rights_basis === 'link_only') {
      if (pdf) throw badRequest('A link-only paper can\'t have a PDF on the site. Choose "open access" or "with permission" if SLNA may host the PDF.');
      if (existing && existing.pdf_url) {
        oldFiles.push(existing.pdf_url);
        values.pdf_url = null;
        values.pdf_name = null;
        values.pdf_size = null;
      }
    }

    const finalPdf = 'pdf_url' in values ? values.pdf_url : existing && existing.pdf_url;
    if (!finalPdf) {
      if (type !== 'research') throw badRequest('Please choose the PDF file.');
      if (!values.external_url) throw badRequest('Please upload the paper as a PDF, or give its DOI or link.');
    }

    const cols = Object.keys(values);
    const params = cols.map((c) => values[c]);
    let row;
    if (existing) {
      row = (await pool.query(
        `UPDATE publications SET ${cols.map((c, i) => `${c} = $${i + 1}`).join(', ')}, updated_at = now()
          WHERE id = $${cols.length + 1} RETURNING *`,
        [...params, existing.id]
      )).rows[0];
    } else {
      const all = cols.concat(['type', 'created_by']);
      row = (await pool.query(
        `INSERT INTO publications (${all.join(', ')}) VALUES (${all.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
        [...params, type, req.user && req.user.id ? req.user.id : null]
      )).rows[0];
    }

    oldFiles.forEach(removeFile);
    res.status(existing ? 200 : 201).json({
      success: true,
      message: `${TYPES[type]} ${existing ? 'updated' : 'added'}.`,
      publication: toJson(row),
    });
  } catch (err) {
    discardUploads(req);
    next(err);
  }
}

router.post('/', requireAuth, uploadPublicationFiles, (req, res, next) => save(req, res, next, null));

router.put('/:id', requireAuth, uploadPublicationFiles, async (req, res, next) => {
  try {
    const existing = (await pool.query('SELECT * FROM publications WHERE id = $1', [parseId(req.params.id)])).rows[0];
    if (!existing) {
      discardUploads(req);
      return res.status(404).json({ success: false, message: 'Publication not found.' });
    }
    return save(req, res, next, existing);
  } catch (err) {
    discardUploads(req);
    return next(err);
  }
});

router.delete('/:id', requireAuth, async (req, res, next) => {
  try {
    const row = (await pool.query('DELETE FROM publications WHERE id = $1 RETURNING *', [parseId(req.params.id)])).rows[0];
    if (!row) return res.status(404).json({ success: false, message: 'Publication not found.' });
    removeFile(row.pdf_url);
    removeFile(row.cover_url);
    Object.keys(ATTACHMENTS).forEach((kind) => removeFile(row[`${kind}_url`]));
    res.json({ success: true, message: `${TYPES[row.type]} deleted.` });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
module.exports.RESEARCH_TYPES = RESEARCH_TYPES;
module.exports.RIGHTS = RIGHTS;
module.exports.SUMMARY_MAX_WORDS = SUMMARY_MAX_WORDS;
