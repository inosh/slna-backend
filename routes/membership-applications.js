const express = require('express');
const crypto = require('crypto');
const path = require('path');
const multer = require('multer');
const PDFDocument = require('pdfkit');

const pool = require('../db/pool');

const { requireAuth } = require('../middleware/auth');
const { membershipLookupLimiter } = require('../middleware/rate-limit');
const { normaliseNic, isValidNic, nicVariants, INVALID_NIC_MESSAGE } = require('../lib/nic');
const {
    putPrivateObject,
    getPrivateObject,
    deletePrivateObject,
    isNotFoundError
} = require('../lib/r2');
const { sendMail, SECRETARY_EMAIL, ADMIN_LOGIN_URL, statusPageUrl, contactDetails } = require('../lib/mail');
const M = require('../lib/membership');

const router = express.Router();

// Membership types accepted on applications (membership_applications.membership_type).
const MEMBERSHIP_TYPES = ['lifetime', 'ordinary', 'associate'];

function membershipTypeOf(value) {
    const type = cleanText(value).toLowerCase();
    return MEMBERSHIP_TYPES.includes(type) ? type : null;
}

// "lifetime" -> "Lifetime Membership"
function membershipLabel(type) {
    return M.CATEGORIES[M.TYPE_TO_CATEGORY[type] || 'LT'];
}

// "An Ordinary Membership", "An Associate Membership", "A Lifetime Membership"
function withArticle(label) {
    return (/^[AEIOU]/i.test(label) ? 'An ' : 'A ') + label;
}

// Associate membership is for students: no job / SLNC details, but a
// student number and the date they registered at the nursing school.
const isStudentType = (type) => type === 'associate';

// "2027-11-24" -> "24 November 2027"
function formatLongDate(value) {
    const dateStr = M.toDateString(value);
    if (!dateStr) return '';
    return new Date(dateStr + 'T00:00:00Z').toLocaleDateString('en-GB', {
        day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC'
    });
}

const PRIVATE_STORAGE_PREFIX = 'membership-applications/';

const MAX_FILE_SIZE = 5 * 1024 * 1024;

const allowedMimeTypes = {
    paymentReceipt: [
        'application/pdf',
        'image/jpeg',
        'image/png'
    ],

    idPhoto: [
        'image/jpeg',
        'image/png'
    ]
};

function cleanText(value) {
    return typeof value === 'string'
        ? value.trim()
        : '';
}

function safeDownloadFilenamePart(value, fallback) {
    const cleaned = cleanText(value)
        .replace(/\./g, '')
        .replace(/\s+/g, '')
        .replace(/[^a-zA-Z0-9_-]/g, '')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '');

    return cleaned || fallback;
}

function getFileExtension(filename, fallbackExtension) {
    const extension = path.extname(filename || '')
        .toLowerCase()
        .replace(/[^a-z0-9.]/g, '');

    return extension || fallbackExtension;
}

function createIdApplicationFilename(application) {
    const membershipNumber = safeDownloadFilenamePart(
        application.membership_number,
        'NoMembershipNumber'
    );

    const nameWithInitials = safeDownloadFilenamePart(
        application.name_with_initials,
        application.full_name
    );

    return (
        membershipNumber +
        '-' +
        nameWithInitials +
        '-ID-Application.pdf'
    );
}

function createIdPhotoFilename(application, originalFilename) {
    const membershipNumber = safeDownloadFilenamePart(
        application.membership_number,
        'NoMembershipNumber'
    );

    const nameWithInitials = safeDownloadFilenamePart(
        application.name_with_initials,
        application.full_name
    );

    const extension = getFileExtension(
        originalFilename,
        '.jpg'
    );

    return (
        membershipNumber +
        '-' +
        nameWithInitials +
        '-ID-Photo' +
        extension
    );
}

function formatPdfDate(value) {
    if (!value) {
        return '';
    }

    const date = new Date(value);

    if (Number.isNaN(date.getTime())) {
        return String(value);
    }

    const day = String(date.getDate()).padStart(2, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const year = date.getFullYear();

    return `${day}/${month}/${year}`;
}

function pdfText(value) {
    if (value === null || value === undefined) {
        return '';
    }

    return String(value);
}

function drawPdfField(doc, label, value, options = {}) {
    const x = options.x || 50;
    const y = options.y || doc.y;
    const labelWidth = options.labelWidth || 180;
    const valueWidth = options.valueWidth || 315;
    const rowHeight = options.rowHeight || 28;

    doc
        .lineWidth(0.5)
        .strokeColor('#222222')
        .rect(x, y, labelWidth, rowHeight)
        .stroke()
        .rect(x + labelWidth, y, valueWidth, rowHeight)
        .stroke();

    doc
        .font('Helvetica-Bold')
        .fontSize(9)
        .fillColor('#111111')
        .text(label, x + 8, y + 9, {
            width: labelWidth - 16,
            lineBreak: false
        });

    doc
        .font('Helvetica')
        .fontSize(9)
        .text(pdfText(value), x + labelWidth + 8, y + 9, {
            width: valueWidth - 16,
            lineBreak: false
        });

    return y + rowHeight;
}

function drawPdfFullWidthField(
    doc,
    label,
    value,
    options = {}
) {
    const x = options.x || 50;
    const y = options.y || doc.y;
    const labelWidth = options.labelWidth || 180;
    const valueWidth = options.valueWidth || 315;
    const rowHeight = options.rowHeight || 36;

    doc
        .lineWidth(0.5)
        .strokeColor('#222222')
        .rect(x, y, labelWidth, rowHeight)
        .stroke()
        .rect(x + labelWidth, y, valueWidth, rowHeight)
        .stroke();

    doc
        .font('Helvetica-Bold')
        .fontSize(9)
        .text(label, x + 8, y + 9, {
            width: labelWidth - 16
        });

    doc
        .font('Helvetica')
        .fontSize(9)
        .text(pdfText(value), x + labelWidth + 8, y + 9, {
            width: valueWidth - 16
        });

    return y + rowHeight;
}

function safeDate(value) {
    if (!value) {
        return null;
    }

    const date = new Date(value);

    if (Number.isNaN(date.getTime())) {
        return null;
    }

    return value;
}

// SLNC registration is not yet mandatory for applicants -- the join form
// lets them tick "I don't have my SLNC registration yet", in which case
// both fields are stored as NULL rather than required.
function hasSlncRegistration(body) {
    return cleanText(body.slncNotRegisteredYet).toLowerCase() !== 'true';
}

function safeOriginalFilename(filename) {
    const baseName = path.basename(filename || 'upload');

    const cleanedName = baseName
        .replace(/\s+/g, '-')
        .replace(/[^a-zA-Z0-9._-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '');

    return cleanedName || 'upload';
}

function makeStoredFilename(file) {
    const timestamp = Date.now();
    const randomPart = crypto.randomBytes(8).toString('hex');
    const originalName = safeOriginalFilename(file.originalname);

    return `${timestamp}-${randomPart}-${originalName}`;
}

function privateStorageKey(file) {
    return `${PRIVATE_STORAGE_PREFIX}${makeStoredFilename(file)}`;
}

function normaliseReferenceNumber(value) {
    return cleanText(value).toUpperCase();
}

// Validates that a storage key read back from the database is actually one
// of ours before we use it to fetch from R2 (defense in depth -- a key
// containing ".." or missing our fixed prefix is rejected).
function validatePrivateStorageKey(storageKey) {
    if (!storageKey || typeof storageKey !== 'string') {
        return null;
    }

    if (!storageKey.startsWith(PRIVATE_STORAGE_PREFIX) || storageKey.includes('..')) {
        return null;
    }

    return storageKey;
}

function applicationToAdminJson(application) {
    return {
        id: application.id,

        referenceNumber: application.reference_number,
        membershipType: application.membership_type,
        applicationStatus: application.application_status,
        membershipNumber: application.membership_number,

        idApplicationStatus: application.id_application_status,
        idApplicationCreatedAt: application.id_application_created_at,
        idApplicationCreatedBy: application.id_application_created_by,

        isManualEntry: application.is_manual_entry,
        manualEntryCreatedAt: application.manual_entry_created_at,
        manualEntryCreatedBy: application.manual_entry_created_by,

        isActive: application.is_active,
        deactivatedAt: application.deactivated_at,
        deactivatedBy: application.deactivated_by,

        fullName: application.full_name,
        nameWithInitials: application.name_with_initials,
        title: application.title,

        nicNumber: application.nic_number,
        dateOfBirth: application.date_of_birth,
        sex: application.sex,
        maritalStatus: application.marital_status,

        permanentAddress: application.permanent_address,
        currentWorkingPlace: application.current_working_place,
        officialAddress: application.official_address,

        mobileNumber: application.mobile_number,
        whatsappNumber: application.whatsapp_number,
        residentialNumber: application.residential_number,
        officeNumber: application.office_number,
        emailAddress: application.email_address,

        slncRegistrationNumber:
        application.slnc_registration_number,

        slncRegistrationDate:
        application.slnc_registration_date,

        designation: application.designation,

        firstAppointmentDate:
        application.first_appointment_date,

        firstAppointmentPlace:
        application.first_appointment_place,

        nursingSchool: application.nursing_school,
        batch: application.batch,

        higherEducationalQualification:
        application.higher_educational_qualification,

        studentNumber: application.student_number,
        instituteRegistrationDate: application.institute_registration_date,

        category: M.TYPE_TO_CATEGORY[application.membership_type] || 'LT',
        paymentAmount: application.payment_amount,
        joinedOn: application.joined_on,

        paymentReference: application.payment_reference,
        transferDate: application.transfer_date,

        statusNote: application.status_note,
        adminNote: application.admin_note,

        submittedAt: application.created_at,
        reviewedAt: application.reviewed_at,
        approvedAt: application.approved_at,
        rejectedAt: application.rejected_at,
        updatedAt: application.updated_at
    };
}

const upload = multer({
    storage: multer.memoryStorage(),

    limits: {
        fileSize: MAX_FILE_SIZE,
        files: 2
    },

    fileFilter: function (req, file, callback) {
        const allowedTypes = allowedMimeTypes[file.fieldname];

        if (!allowedTypes) {
            return callback(
                new Error('Unexpected upload field.')
            );
        }

        if (!allowedTypes.includes(file.mimetype)) {
            return callback(
                new Error(
                    `Invalid file type for ${file.fieldname}.`
                )
            );
        }

        return callback(null, true);
    }
});

function deleteUploadedFiles(files) {
    if (!files) {
        return;
    }

    Object.values(files)
        .flat()
        .forEach(function (file) {
            if (file && file.key) {
                deletePrivateObject(file.key).catch(function () {});
            }
        });
}

// SLNA-LT-20261124-AB12CD34 / SLNA-OM-... / SLNA-AM-...
function createReferenceNumber(category) {
    const date = new Date();

    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');

    const randomPart = crypto
        .randomBytes(4)
        .toString('hex')
        .toUpperCase();

    return `SLNA-${category || 'LT'}-${year}${month}${day}-${randomPart}`;
}

async function createUniqueReferenceNumber(category) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
        const referenceNumber = createReferenceNumber(category);

        const result = await pool.query(
            `
                SELECT 1
                FROM membership_applications
                WHERE reference_number = $1
            `,
            [referenceNumber]
        );

        if (result.rowCount === 0) {
            return referenceNumber;
        }
    }

    throw new Error(
        'Could not generate a unique application reference number.'
    );
}

function sendApplicationReceivedEmail(application) {
    const fullName = cleanText(application.fullName);
    const referenceNumber = application.referenceNumber;

    return sendMail({
        to: application.emailAddress,
        subject: `SLNA Membership Application Received - ${referenceNumber}`,
        text:
            `Dear ${fullName},\n\n` +
            `Thank you for applying for SLNA ${membershipLabel(application.membershipType)}. ` +
            'Your application has been received and is awaiting review.\n\n' +
            `Reference number: ${referenceNumber}\n\n` +
            'Please save this reference number. You can check your ' +
            'application status at any time using this reference number ' +
            `or your NIC:\n${statusPageUrl(referenceNumber)}\n\n` +
            'Regards,\nSri Lanka Nurses Association'
    });
}

// What an applicant should do next when more information is needed or the
// application was rejected. The public status check shows the same sentence.
function applicantFollowUp(application) {
    const status = application.applicationStatus;

    if (status !== 'more_information_required' && status !== 'rejected') {
        return null;
    }

    const contact = contactDetails();
    const call = contact.phoneDisplay ? `, or call ${contact.phoneDisplay}` : '';
    const message = status === 'more_information_required'
        ? `Please reply by email to ${contact.email} quoting your reference number ${application.referenceNumber}${call}.`
        : `If you have any questions, please email ${contact.email} quoting your reference number ${application.referenceNumber}${call}.`;

    return { message, ...contact };
}

function sendSecretaryNewApplicationEmail(application) {
    if (!SECRETARY_EMAIL.length) {
        return Promise.resolve({ sent: false });
    }

    return sendMail({
        to: SECRETARY_EMAIL,
        subject: `New SLNA ${membershipLabel(application.membershipType)} Application - ${application.referenceNumber}`,
        text:
            `A new ${membershipLabel(application.membershipType)} application was submitted.\n\n` +
            `Category: ${membershipLabel(application.membershipType)}\n` +
            (application.paymentAmount != null ? `Fee: LKR ${Number(application.paymentAmount).toLocaleString('en-LK')}\n` : '') +
            `Applicant: ${application.fullName}\n` +
            `Title: ${application.title}\n` +
            `NIC: ${application.nicNumber}\n` +
            `Email: ${application.emailAddress}\n` +
            `Mobile number: ${application.mobileNumber}\n` +
            `${isStudentType(application.membershipType) ? 'Nursing school / university' : 'Working place'}: ${application.currentWorkingPlace}\n` +
            `Reference number: ${application.referenceNumber}\n\n` +
            'Please log in to the staff admin dashboard to review this ' +
            `application:\n${ADMIN_LOGIN_URL}\n\n` +
            'Regards,\nSri Lanka Nurses Association'
    });
}

function sendApplicationApprovedEmail(application) {
    const fullName = cleanText(application.fullName);

    return sendMail({
        to: application.emailAddress,
        subject: `SLNA ${membershipLabel(application.membershipType)} Approved - ${application.referenceNumber}`,
        text:
            `Dear ${fullName},\n\n` +
            `Congratulations! Your SLNA ${membershipLabel(application.membershipType)} application ` +
            '(reference ' + application.referenceNumber + ') has been approved.\n\n' +
            `Your membership number: ${application.membershipNumber}\n` +
            (application.validUntil
                ? `Valid until: ${formatLongDate(application.validUntil)}\n\n` +
                  'This is an annual membership. We will email you before it is ' +
                  'due for renewal, and you can renew online at any time:\n' +
                  `${M.siteUrl()}/pages/renew-membership.html\n\n`
                : 'Valid for life.\n\n') +
            'Please keep this membership number for your records.\n\n' +
            'Regards,\nSri Lanka Nurses Association'
    });
}

function sendSecretaryApplicationApprovedEmail(application) {
    if (!SECRETARY_EMAIL.length) {
        return Promise.resolve({ sent: false });
    }

    return sendMail({
        to: SECRETARY_EMAIL,
        subject: `Membership Application Approved - ${application.membershipNumber} (${application.referenceNumber})`,
        text:
            `${withArticle(membershipLabel(application.membershipType))} application was approved` +
            (application.approvedBy ? ` by ${application.approvedBy}` : '') +
            '.\n\n' +
            `Membership number assigned: ${application.membershipNumber}\n` +
            `Category: ${membershipLabel(application.membershipType)}\n` +
            (application.validUntil ? `Valid until: ${formatLongDate(application.validUntil)}\n` : 'Valid for life\n') +
            `Applicant: ${application.fullName}\n` +
            `Name with initials: ${application.nameWithInitials || '-'}\n` +
            `Title: ${application.title || '-'}\n` +
            `NIC: ${application.nicNumber || '-'}\n` +
            `Email: ${application.emailAddress}\n` +
            `Mobile number: ${application.mobileNumber || '-'}\n` +
            (isStudentType(application.membershipType)
                ? `Nursing school / university: ${application.currentWorkingPlace || '-'}\n` +
                  `Student number: ${application.studentNumber || '-'}\n`
                : `Working place: ${application.currentWorkingPlace || '-'}\n` +
                  `Designation: ${application.designation || '-'}\n`) +
            `Reference number: ${application.referenceNumber}\n\n` +
            'The ID application can now be prepared from the staff admin ' +
            'dashboard (Membership Applications, "ID Application" tab):\n' +
            `${ADMIN_LOGIN_URL}\n\n` +
            'Regards,\nSri Lanka Nurses Association'
    });
}

// Covers both "more_information_required" and "rejected" -- the wording
// mirrors the message shown on the public application status-check page.
function sendApplicationDecisionEmail(application) {
    const fullName = cleanText(application.fullName);
    const isRejected = application.applicationStatus === 'rejected';

    const label = membershipLabel(application.membershipType);

    const subject = isRejected
        ? `SLNA ${label} Application Rejected - ${application.referenceNumber}`
        : `More Information Required for Your SLNA Membership Application - ${application.referenceNumber}`;

    const resubmitNote = 'If you wish to apply again, please submit a new ' +
        'membership application after addressing the feedback above.';

    const followUp = applicantFollowUp(application);

    return sendMail({
        to: application.emailAddress,
        subject,
        text:
            `Dear ${fullName},\n\n` +
            `Your SLNA ${label} application (reference ${application.referenceNumber}) ` +
            (isRejected ? 'has been rejected.' : 'requires more information.') +
            '\n\n' +
            (application.statusNote
                ? (isRejected ? 'Reason' : 'Information needed') + ` - ${application.statusNote}\n\n`
                : '') +
            (isRejected ? `${resubmitNote}\n\n` : '') +
            `${followUp.message}\n\n` +
            'You can check your application status at any time:\n' +
            `${statusPageUrl(application.referenceNumber)}\n\n` +
            'Regards,\nSri Lanka Nurses Association'
    });
}

function validationError(message, details) {
    const error = new Error(message);

    error.statusCode = 400;
    error.details = details || null;

    return error;
}

function validateRequiredFields(body) {
    // Older forms didn't send a type: those are Lifetime applications.
    const type = cleanText(body.membershipType) ? membershipTypeOf(body.membershipType) : 'lifetime';
    const student = isStudentType(type);

    const requiredFields = [
        ['fullName', 'Full name is required.'],
        ['nameWithInitials', 'Name with initials is required.'],
        ['title', 'Title is required.'],
        ['nicNumber', 'National ID number is required.'],
        ['dateOfBirth', 'Date of birth is required.'],
        ['sex', 'Sex is required.'],
        ['maritalStatus', 'Marital status is required.'],
        ['permanentAddress', 'Permanent address is required.'],
        ['currentWorkingPlace', student
            ? 'Current nursing school / university is required.'
            : 'Current working place is required.'],
        ['mobileNumber', 'Mobile number is required.'],
        ['emailAddress', 'Email address is required.'],
        ['nursingSchool', 'Nursing school / university is required.'],
        ['batch', 'Batch is required.'],
        ['declaration', 'You must confirm the declaration.']
    ].concat(student
        ? [
            ['studentNumber', 'Student number is required.'],
            ['instituteRegistrationDate', 'The date you registered at the nursing school is required.']
        ]
        : [
            ['officialAddress', 'Official address is required.'],
            ['designation', 'Designation is required.'],
            ['firstAppointmentDate', 'First appointment date is required.'],
            ['firstAppointmentPlace', 'First appointment place is required.']
        ]);

    const errors = [];

    if (!type) {
        errors.push('Please choose a membership category.');
    }

    requiredFields.forEach(function ([field, message]) {
        if (!cleanText(body[field])) {
            errors.push(message);
        }
    });

    if (
        cleanText(body.sex) !== 'Male' &&
        cleanText(body.sex) !== 'Female'
    ) {
        errors.push('Please select Male or Female.');
    }

    if (
        cleanText(body.declaration).toLowerCase() !== 'true'
    ) {
        errors.push(
            'You must confirm that the information is accurate.'
        );
    }

    const email = cleanText(body.emailAddress);

    if (
        email &&
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
        errors.push('Please enter a valid email address.');
    }

    if (cleanText(body.nicNumber) && !isValidNic(body.nicNumber)) {
        errors.push(INVALID_NIC_MESSAGE);
    }

    if (!safeDate(body.dateOfBirth)) {
        errors.push('Please provide a valid date of birth.');
    }

    if (!student && hasSlncRegistration(body)) {
        if (!cleanText(body.slncRegistrationNumber)) {
            errors.push('SLNC registration number is required.');
        }

        if (!safeDate(body.slncRegistrationDate)) {
            errors.push('Please provide a valid SLNC registration date.');
        }
    }

    if (!student && cleanText(body.firstAppointmentDate) && !safeDate(body.firstAppointmentDate)) {
        errors.push('Please provide a valid first appointment date.');
    }

    if (student && cleanText(body.instituteRegistrationDate) && !safeDate(body.instituteRegistrationDate)) {
        errors.push('Please provide a valid nursing school registration date.');
    }

    if (errors.length > 0) {
        throw validationError(
            'Please correct the application details below.',
            errors
        );
    }
}

function requireUploadedFiles(files) {
    const missingFiles = [];

    if (!files || !files.paymentReceipt || !files.paymentReceipt[0]) {
        missingFiles.push('Bank receipt is required.');
    }

    if (!files || !files.idPhoto || !files.idPhoto[0]) {
        missingFiles.push('Passport-size photograph is required.');
    }

    if (missingFiles.length > 0) {
        throw validationError(
            'Please upload all required documents.',
            missingFiles
        );
    }
}

/*
 * One application per person: refuse a new application when the NIC (old or
 * new form) already belongs to a member -- an approved application or the
 * pre-digital lifetime roll -- or to an application still being processed.
 * A rejected application doesn't block applying again. Checked here rather
 * than with a database constraint, so no schema change is needed.
 */
async function rejectDuplicateApplication(nicNumber) {
    const variants = nicVariants(nicNumber);

    // Any member, in any category (the members table holds approved
    // applications and the legacy lifetime roll).
    const member = await pool.query(
        `
            SELECT membership_number, category, is_active
            FROM members
            WHERE UPPER(REPLACE(nic_number, ' ', '')) = ANY($1)
            ORDER BY is_active DESC
            LIMIT 1
        `,
        [variants]
    );

    if (member.rowCount > 0) {
        const found = member.rows[0];
        const error = validationError(
            `You are already an SLNA member (${M.CATEGORIES[found.category]}, ` +
            `membership number ${found.membership_number}). ` +
            (found.category === 'LT'
                ? 'If you have lost your membership number, use the "Find My Membership Number" tab.'
                : 'To renew or upgrade your membership, please use the Renew Membership page.')
        );
        error.statusCode = 409;
        throw error;
    }

    const open = await pool.query(
        `
            SELECT reference_number
            FROM membership_applications
            WHERE UPPER(REPLACE(nic_number, ' ', '')) = ANY($1)
              AND application_status IN ('pending', 'under_review', 'more_information_required')
            ORDER BY created_at DESC
            LIMIT 1
        `,
        [variants]
    );

    if (open.rowCount > 0) {
        const error = validationError(
            `You already have an application in progress (${open.rows[0].reference_number}). ` +
            'You can check it on the "Check Status" tab.'
        );
        error.statusCode = 409;
        throw error;
    }
}

/*
 * Public: early duplicate check for the join form. Called as soon as the
 * applicant enters their NIC, so someone who is already a member, or who
 * already has an application in progress, finds out before filling in the
 * rest of the form and uploading files. Same rules and messages as the
 * check made when the form is submitted (rejectDuplicateApplication), which
 * stays in place.
 *
 * POST /api/membership/applications/check-nic   { nicNumber }
 *   -> 200 { success: true, available: true }
 *   -> 200 { success: true, available: false, message }
 */
router.post(
    '/applications/check-nic',

    membershipLookupLimiter,

    async function (req, res, next) {
        try {
            const nicNumber = cleanText(req.body.nicNumber);

            if (!nicNumber || !isValidNic(nicNumber)) {
                return res.status(400).json({
                    success: false,
                    message: INVALID_NIC_MESSAGE
                });
            }

            try {
                await rejectDuplicateApplication(nicNumber);
            } catch (error) {
                if (error.statusCode === 409) {
                    return res.json({
                        success: true,
                        available: false,
                        message: error.message
                    });
                }

                throw error;
            }

            return res.json({ success: true, available: true });
        } catch (error) {
            return next(error);
        }
    }
);

router.post(
    '/applications',

    upload.fields([
        { name: 'paymentReceipt', maxCount: 1 },
        { name: 'idPhoto', maxCount: 1 }
    ]),

    async function (req, res, next) {
        try {
            validateRequiredFields(req.body);
            requireUploadedFiles(req.files);
            await rejectDuplicateApplication(req.body.nicNumber);

            const membershipType = membershipTypeOf(req.body.membershipType) || 'lifetime';
            const category = M.TYPE_TO_CATEGORY[membershipType];
            const student = isStudentType(membershipType);
            const fees = await M.loadFees();
            const paymentAmount = fees[category] ? fees[category].amount : null;

            const referenceNumber = await createUniqueReferenceNumber(category);

            const receipt = req.files.paymentReceipt[0];
            const photo = req.files.idPhoto[0];

            receipt.key = privateStorageKey(receipt);
            photo.key = privateStorageKey(photo);

            await putPrivateObject(receipt.key, receipt.buffer, receipt.mimetype);
            await putPrivateObject(photo.key, photo.buffer, photo.mimetype);

            const result = await pool.query(
                `
                    INSERT INTO membership_applications (
                        reference_number,
                        membership_type,
                        application_status,

                        full_name,
                        name_with_initials,
                        title,
                        nic_number,
                        date_of_birth,
                        sex,
                        marital_status,

                        permanent_address,
                        current_working_place,
                        official_address,
                        mobile_number,
                        whatsapp_number,
                        residential_number,
                        office_number,
                        email_address,

                        slnc_registration_number,
                        slnc_registration_date,
                        designation,
                        first_appointment_date,
                        first_appointment_place,
                        nursing_school,
                        batch,
                        higher_educational_qualification,

                        payment_reference,
                        transfer_date,
                        payment_receipt_path,
                        payment_receipt_original_name,

                        id_photo_path,
                        id_photo_original_name,

                        student_number,
                        institute_registration_date,
                        payment_amount,

                        declaration_confirmed
                    )
                    VALUES (
                               $1, $34, 'pending',

                               $2, $3, $4, $5, $6, $7, $8,

                               $9, $10, $11, $12, $13, $14, $15,

                               $16, $17, $18, $19, $20, $21, $22,

                               $23, $24, $25, $26,

                               $27, $28,

                               $29, $30,

                               $31, $32, $33,

                               TRUE
                           )
                        RETURNING
            reference_number,
            application_status,
            created_at
                `,
                [
                    referenceNumber,

                    cleanText(req.body.fullName),
                    cleanText(req.body.nameWithInitials),
                    cleanText(req.body.title),
                    normaliseNic(req.body.nicNumber),
                    safeDate(req.body.dateOfBirth),
                    cleanText(req.body.sex),
                    cleanText(req.body.maritalStatus),

                    cleanText(req.body.permanentAddress),
                    cleanText(req.body.currentWorkingPlace),
                    student ? null : cleanText(req.body.officialAddress) || null,
                    cleanText(req.body.mobileNumber),
                    cleanText(req.body.whatsappNumber) || null,
                    cleanText(req.body.residentialNumber) || null,
                    cleanText(req.body.officeNumber) || null,
                    cleanText(req.body.emailAddress).toLowerCase(),

                    !student && hasSlncRegistration(req.body) ? cleanText(req.body.slncRegistrationNumber) : null,
                    !student && hasSlncRegistration(req.body) ? safeDate(req.body.slncRegistrationDate) : null,
                    student ? null : cleanText(req.body.designation),
                    student ? null : safeDate(req.body.firstAppointmentDate),
                    student ? null : cleanText(req.body.firstAppointmentPlace) || null,
                    cleanText(req.body.nursingSchool) || null,
                    cleanText(req.body.batch) || null,
                    cleanText(req.body.higherEducationalQualification) || null,

                    cleanText(req.body.paymentReference) || null,
                    safeDate(req.body.transferDate),

                    receipt.key,
                    receipt.originalname,

                    photo.key,
                    photo.originalname,

                    student ? cleanText(req.body.studentNumber) : null,
                    student ? safeDate(req.body.instituteRegistrationDate) : null,
                    paymentAmount,
                    membershipType
                ]
            );

            const emailApplication = {
                fullName: cleanText(req.body.fullName),
                emailAddress: cleanText(req.body.emailAddress).toLowerCase(),
                referenceNumber: result.rows[0].reference_number,
                title: cleanText(req.body.title),
                nicNumber: cleanText(req.body.nicNumber),
                mobileNumber: cleanText(req.body.mobileNumber),
                currentWorkingPlace: cleanText(req.body.currentWorkingPlace),
                membershipType,
                paymentAmount
            };

            sendApplicationReceivedEmail(emailApplication);
            sendSecretaryNewApplicationEmail(emailApplication);

            return res.status(201).json({
                success: true,
                message:
                    `Your ${membershipLabel(membershipType)} application has been received and is awaiting review.`,
                membershipType,
                category,
                referenceNumber: result.rows[0].reference_number,
                status: result.rows[0].application_status,
                submittedAt: result.rows[0].created_at
            });
        } catch (error) {
            deleteUploadedFiles(req.files);
            return next(error);
        }
    }
);

/*
 * Admin: list every membership application.
 *
 * GET /api/membership/admin/applications
 */
router.get(
    '/admin/applications',

    requireAuth,

    async function (req, res, next) {
        try {
            const result = await pool.query(
                `
                    SELECT
                        id,

                        reference_number,
                        membership_type,
                        application_status,
                        membership_number,
                        id_application_status,
                        id_application_created_at,
                        id_application_created_by,

                        is_manual_entry,
                        manual_entry_created_at,
                        manual_entry_created_by,

                        is_active,
                        deactivated_at,
                        deactivated_by,

                        full_name,
                        name_with_initials,
                        title,

                        nic_number,
                        date_of_birth,
                        sex,
                        marital_status,

                        permanent_address,
                        current_working_place,
                        official_address,

                        mobile_number,
                        whatsapp_number,
                        residential_number,
                        office_number,
                        email_address,

                        slnc_registration_number,
                        slnc_registration_date,
                        designation,

                        first_appointment_date,
                        first_appointment_place,

                        nursing_school,
                        batch,
                        higher_educational_qualification,

                        payment_reference,
                        transfer_date,

                        student_number,
                        institute_registration_date,
                        payment_amount,
                        joined_on,

                        status_note,
                        admin_note,

                        created_at,
                        updated_at,
                        reviewed_at,
                        approved_at,
                        rejected_at
                    FROM membership_applications
                    ORDER BY
                        CASE application_status
                            WHEN 'pending' THEN 1
                            WHEN 'under_review' THEN 2
                            WHEN 'more_information_required' THEN 3
                            WHEN 'approved' THEN 4
                            WHEN 'rejected' THEN 5
                            ELSE 6
                        END,
                        created_at DESC
                `
            );

            return res.json({
                success: true,
                applications: result.rows.map(
                    applicationToAdminJson
                )
            });
        } catch (error) {
            return next(error);
        }
    }
);

/*
 * Admin: suggest the next membership number, so the admin doesn't have to
 * look up the last one assigned by hand when approving an application or
 * manually adding a member. It's a suggestion only -- the field it fills
 * stays editable, since numbering gaps/corrections are an admin call, not
 * something this endpoint should enforce.
 *
 * Each category has its own series: "LT n" (continuing the existing
 * Lifetime numbers), "OM n" and "AM n". Old pre-digital numbers in other
 * formats (e.g. "W 266") don't count, and numbers reserved after an upgrade
 * are never suggested again (see lib/membership.js suggestMembershipNumber).
 *
 * GET /api/membership/admin/next-membership-number?category=OM
 */
router.get(
    '/admin/next-membership-number',

    requireAuth,

    async function (req, res, next) {
        try {
            // ?category=LT|OM|AM (or lifetime|ordinary|associate); Lifetime by default.
            const raw = cleanText(req.query.category);
            const category = M.CATEGORIES[raw.toUpperCase()]
                ? raw.toUpperCase()
                : (M.TYPE_TO_CATEGORY[raw.toLowerCase()] || 'LT');

            return res.json({
                success: true,
                category,
                membershipNumber: await M.suggestMembershipNumber(category)
            });
        } catch (error) {
            return next(error);
        }
    }
);

/*
 * Admin: update application workflow status.
 *
 * PATCH /api/membership/admin/applications/:referenceNumber/status
 *
 * Body:
 * {
 *   "status": "approved" | "rejected" | "more_information_required" | "under_review",
 *   "membershipNumber": "LT-000001",
 *   "statusNote": "Optional message visible to applicant",
 *   "adminNote": "Optional internal note"
 * }
 */
router.patch(
    '/admin/applications/:referenceNumber/status',

    requireAuth,

    async function (req, res, next) {
        const client = await pool.connect();

        try {
            const referenceNumber = normaliseReferenceNumber(
                req.params.referenceNumber
            );

            const allowedStatuses = [
                'pending',
                'under_review',
                'more_information_required',
                'approved',
                'rejected'
            ];

            const status = cleanText(req.body.status).toLowerCase();
            const statusNote = cleanText(req.body.statusNote);
            const adminNote = cleanText(req.body.adminNote);

            if (!referenceNumber) {
                throw validationError(
                    'Application reference number is required.'
                );
            }

            if (!allowedStatuses.includes(status)) {
                throw validationError(
                    'Please provide a valid membership application status.'
                );
            }

            if (status === 'approved' && !cleanText(req.body.membershipNumber)) {
                throw validationError(
                    'A membership number is required when approving an application.'
                );
            }

            await client.query('BEGIN');

            const existingResult = await client.query(
                'SELECT * FROM membership_applications WHERE reference_number = $1 FOR UPDATE',
                [referenceNumber]
            );

            if (existingResult.rowCount === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({
                    success: false,
                    message: 'Membership application not found.'
                });
            }

            const existing = existingResult.rows[0];

            // Once approved, the person is a member: their record is managed
            // from the Member Directory (renewals, upgrades, deactivation),
            // so the application itself can no longer change status.
            if (existing.application_status === 'approved') {
                throw validationError(
                    'This application is already approved. Manage the member from the Member Directory.'
                );
            }

            const category = M.TYPE_TO_CATEGORY[existing.membership_type] || 'LT';
            let membershipNumber = existing.membership_number;
            let joinedOn = existing.joined_on ? M.toDateString(existing.joined_on) : null;
            let validUntil = null;

            if (status === 'approved') {
                try {
                    membershipNumber = await M.checkMembershipNumber(req.body.membershipNumber, category, null, client);
                } catch (numberError) {
                    numberError.field = 'membershipNumber';
                    throw numberError;
                }

                // The same person can't become a member twice.
                const sameNic = existing.nic_number
                    ? await client.query(
                        `SELECT membership_number FROM members
                          WHERE UPPER(REPLACE(nic_number, ' ', '')) = ANY($1) LIMIT 1`,
                        [nicVariants(existing.nic_number)]
                    )
                    : { rowCount: 0 };

                if (sameNic.rowCount > 0) {
                    throw validationError(
                        `A member with this NIC already exists (${sameNic.rows[0].membership_number}). ` +
                        'Renew or upgrade that membership instead.'
                    );
                }

                // Annual memberships run 12 months from the start date
                // (default: the day the application was submitted).
                // Lifetime members are members from the approval date.
                if (M.isAnnual(category)) {
                    const typed = cleanText(req.body.joinedOn);
                    if (typed && !/^\d{4}-\d{2}-\d{2}$/.test(typed)) {
                        throw validationError('Please enter a valid membership start date.');
                    }
                    joinedOn = typed || M.toDateString(existing.created_at);
                    validUntil = M.addYear(joinedOn);
                } else {
                    joinedOn = M.today();
                }
            }

            const reviewedBy = req.user && req.user.id ? req.user.id : null;

            const result = await client.query(
                `
                    UPDATE membership_applications
                    SET
                        application_status = $1::varchar,
                        membership_number = $2::varchar,
                        status_note = $3::text,
                        admin_note = $4::text,
                        reviewed_by = $5::bigint,
                        reviewed_at = NOW(),
                        approved_at = CASE WHEN $1::varchar = 'approved' THEN NOW() ELSE approved_at END,
                        rejected_at = CASE WHEN $1::varchar = 'rejected' THEN NOW() ELSE rejected_at END,
                        joined_on = CASE WHEN $1::varchar = 'approved' THEN $7::date ELSE joined_on END,
                        updated_at = NOW()
                    WHERE reference_number = $6::varchar
                    RETURNING *
                `,
                [
                    status,
                    membershipNumber || null,
                    statusNote || null,
                    adminNote || null,
                    reviewedBy,
                    referenceNumber,
                    joinedOn
                ]
            );

            const updated = result.rows[0];

            if (status === 'approved') {
                await createMemberFromApplication(client, updated, {
                    category,
                    joinedOn,
                    validUntil,
                    source: updated.is_manual_entry ? 'manual' : 'application'
                });
            }

            await client.query('COMMIT');

            const decisionEmailApplication = {
                fullName: updated.full_name,
                emailAddress: updated.email_address,
                referenceNumber: updated.reference_number,
                membershipNumber: updated.membership_number,
                membershipType: updated.membership_type,
                validUntil,
                statusNote: updated.status_note,
                applicationStatus: updated.application_status,
                nameWithInitials: updated.name_with_initials,
                title: updated.title,
                nicNumber: updated.nic_number,
                mobileNumber: updated.mobile_number,
                currentWorkingPlace: updated.current_working_place,
                designation: updated.designation,
                studentNumber: updated.student_number,
                approvedBy: req.user && req.user.username ? req.user.username : null
            };

            if (status === 'approved') {
                sendApplicationApprovedEmail(decisionEmailApplication);
                sendSecretaryApplicationApprovedEmail(decisionEmailApplication);
            } else if (status === 'more_information_required' || status === 'rejected') {
                sendApplicationDecisionEmail(decisionEmailApplication);
            }

            return res.json({
                success: true,
                message: 'Membership application status updated successfully.',
                application: applicationToAdminJson(updated)
            });
        } catch (error) {
            await client.query('ROLLBACK').catch(function () {});

            if (
                error &&
                error.code === '23505' &&
                /membership_number/.test(error.constraint || '')
            ) {
                return res.status(409).json({
                    success: false,
                    message:
                        'This membership number is already assigned to another member. Please enter a different membership number.',
                    field: 'membershipNumber'
                });
            }

            if (error && error.field === 'membershipNumber') {
                return res.status(409).json({
                    success: false,
                    message: error.message,
                    field: 'membershipNumber'
                });
            }

            return next(error);
        } finally {
            client.release();
        }
    }
);

// Columns copied from an application into its members row.
const MEMBER_COPY_COLUMNS = [
    'membership_number', 'full_name', 'name_with_initials', 'title', 'nic_number',
    'date_of_birth', 'sex', 'marital_status', 'permanent_address',
    'current_working_place', 'official_address', 'mobile_number',
    'whatsapp_number', 'residential_number', 'office_number', 'email_address',
    'slnc_registration_number', 'slnc_registration_date', 'designation',
    'first_appointment_date', 'first_appointment_place', 'nursing_school',
    'batch', 'higher_educational_qualification', 'student_number',
    'institute_registration_date', 'is_active', 'admin_note'
];

// Creates the members row for a just-approved (or manually added)
// application, inside the caller's transaction.
async function createMemberFromApplication(client, application, options) {
    const columns = MEMBER_COPY_COLUMNS.concat([
        'category', 'joined_on', 'category_since', 'valid_until', 'source', 'application_id'
    ]);

    const values = MEMBER_COPY_COLUMNS.map(function (col) { return application[col]; }).concat([
        options.category,
        options.joinedOn,
        options.joinedOn,
        options.validUntil,
        options.source,
        application.id
    ]);

    const placeholders = columns.map(function (_, i) { return '$' + (i + 1); }).join(', ');

    const inserted = await client.query(
        `INSERT INTO members (${columns.join(', ')}) VALUES (${placeholders})
         ON CONFLICT (application_id) DO NOTHING
         RETURNING *`,
        values
    );

    return inserted.rows[0];
}

/*
 * Admin: update a member's personal/contact/professional details.
 * Deliberately excludes membershipNumber, referenceNumber, and every
 * workflow field (status, notes, timestamps) -- those stay with the
 * /status endpoint above. This is only for correcting/filling in the
 * person's own information after the fact.
 *
 * PATCH /api/membership/admin/applications/:referenceNumber/details
 */
const PERSONAL_DETAIL_FIELDS = [
    ['fullName', 'full_name', 'Full name', true],
    ['nameWithInitials', 'name_with_initials', 'Name with initials', true],
    ['title', 'title', 'Title', true],
    ['nicNumber', 'nic_number', 'National ID number', true],
    ['dateOfBirth', 'date_of_birth', 'Date of birth', true],
    ['sex', 'sex', 'Sex', true],
    ['maritalStatus', 'marital_status', 'Marital status', true],
    ['permanentAddress', 'permanent_address', 'Permanent address', true],
    ['currentWorkingPlace', 'current_working_place', 'Current working place', true],
    ['officialAddress', 'official_address', 'Official address', false],
    ['mobileNumber', 'mobile_number', 'Mobile number', true],
    ['whatsappNumber', 'whatsapp_number', 'WhatsApp number', false],
    ['residentialNumber', 'residential_number', 'Residential number', false],
    ['officeNumber', 'office_number', 'Office number', false],
    ['emailAddress', 'email_address', 'Email address', true],
    ['slncRegistrationNumber', 'slnc_registration_number', 'SLNC registration number', false],
    ['slncRegistrationDate', 'slnc_registration_date', 'SLNC registration date', false],
    ['designation', 'designation', 'Designation', true],
    ['firstAppointmentDate', 'first_appointment_date', 'First appointment date', false],
    ['firstAppointmentPlace', 'first_appointment_place', 'First appointment place', false],
    ['nursingSchool', 'nursing_school', 'Nursing school', false],
    ['batch', 'batch', 'Batch', false],
    ['higherEducationalQualification', 'higher_educational_qualification', 'Higher educational qualification', false]
];

router.patch(
    '/admin/applications/:referenceNumber/details',

    requireAuth,

    async function (req, res, next) {
        try {
            const referenceNumber = normaliseReferenceNumber(
                req.params.referenceNumber
            );

            if (!referenceNumber) {
                throw validationError(
                    'Application reference number is required.'
                );
            }

            const updates = [];
            const values = [];

            for (const [jsonKey, column, label, required] of PERSONAL_DETAIL_FIELDS) {
                if (!(jsonKey in req.body)) continue;

                let value = req.body[jsonKey];
                value = typeof value === 'string' ? cleanText(value) : value;
                value = value === '' ? null : value;

                if (required && value === null) {
                    throw validationError(`${label} cannot be empty.`);
                }

                if (jsonKey === 'sex' && value && !['Male', 'Female'].includes(value)) {
                    throw validationError('Sex must be Male or Female.');
                }

                values.push(value);
                updates.push(`${column} = $${values.length}`);
            }

            if (!updates.length) {
                throw validationError('No fields to update were provided.');
            }

            values.push(referenceNumber);

            const result = await pool.query(
                `
                    UPDATE membership_applications
                    SET ${updates.join(', ')}, updated_at = NOW()
                    WHERE reference_number = $${values.length}
                    RETURNING *
                `,
                values
            );

            if (!result.rowCount) {
                return res.status(404).json({
                    success: false,
                    message: 'Membership application not found.'
                });
            }

            // Keep the member's own record (members table) in step.
            values[values.length - 1] = result.rows[0].id;
            await pool.query(
                `UPDATE members SET ${updates.join(', ')}, updated_at = NOW()
                  WHERE application_id = $${values.length}`,
                values
            );

            return res.json({
                success: true,
                application: applicationToAdminJson(result.rows[0])
            });
        } catch (error) {
            return next(error);
        }
    }
);

/*
 * Admin: manually record a member who was accepted outside the normal
 * online application flow -- e.g. someone who filled in a paper/PDF copy
 * of the join form and handed it to the secretary directly instead of
 * submitting it online. This creates an already-approved
 * membership_applications row (same table, same shape the admin edits
 * elsewhere), minus the paperwork a digital submission always has
 * (payment receipt, ID photo, declaration) -- there's nothing to upload
 * or confirm here. It shows up in Member Directory -> Newly Accepted like
 * any other accepted member, flagged with is_manual_entry for audit, and
 * is deliberately excluded from the Lifetime Membership Applications
 * review tab (filtered out in js/admin-panel.js) since there's nothing
 * left to review -- it's already decided.
 *
 * Only membershipNumber and nameWithInitials are required, mirroring
 * POST /legacy-members -- everything else can be filled in later through
 * the same "Edit" action used for any other newly-accepted member.
 *
 * POST /api/membership/admin/applications/manual
 */
router.post(
    '/admin/applications/manual',

    requireAuth,

    async function (req, res, next) {
        try {
            const membershipNumber = cleanText(req.body.membershipNumber);
            const nameWithInitials = cleanText(req.body.nameWithInitials);

            if (!membershipNumber) {
                throw validationError('Membership number is required.');
            }

            if (!nameWithInitials) {
                throw validationError('Name with initials is required.');
            }

            const sex = cleanText(req.body.sex);

            if (sex && sex !== 'Male' && sex !== 'Female') {
                throw validationError('Sex must be Male or Female.');
            }

            const emailAddress = cleanText(req.body.emailAddress).toLowerCase();

            if (emailAddress && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailAddress)) {
                throw validationError('Please enter a valid email address.');
            }

            // Unique across every member, including old numbers reserved
            // after an upgrade.
            if (await M.numberTaken(membershipNumber)) {
                throw validationError(
                    'This membership number is already assigned to another member. Please use a different number.'
                );
            }

            const fullName = cleanText(req.body.fullName) || nameWithInitials;
            const referenceNumber = await createUniqueReferenceNumber('LT');
            const addedBy = req.user && req.user.id ? req.user.id : null;

            const result = await pool.query(
                `
                    INSERT INTO membership_applications (
                        reference_number,
                        membership_type,
                        application_status,
                        membership_number,

                        full_name,
                        name_with_initials,
                        title,
                        nic_number,
                        date_of_birth,
                        sex,
                        marital_status,

                        permanent_address,
                        current_working_place,
                        official_address,
                        mobile_number,
                        whatsapp_number,
                        residential_number,
                        office_number,
                        email_address,

                        slnc_registration_number,
                        slnc_registration_date,
                        designation,
                        first_appointment_date,
                        first_appointment_place,
                        nursing_school,
                        batch,
                        higher_educational_qualification,

                        declaration_confirmed,
                        is_manual_entry,
                        manual_entry_created_by,
                        manual_entry_created_at,

                        reviewed_by,
                        reviewed_at,
                        approved_at
                    )
                    VALUES (
                        $1, 'lifetime', 'approved', $2,

                        $3, $4, $5, $6, $7, $8, $9,

                        $10, $11, $12, $13, $14, $15, $16, $17,

                        $18, $19, $20, $21, $22, $23, $24, $25,

                        FALSE, TRUE, $26, NOW(),

                        $26, NOW(), NOW()
                    )
                    RETURNING *
                `,
                [
                    referenceNumber,
                    membershipNumber,

                    fullName,
                    nameWithInitials,
                    cleanText(req.body.title) || null,
                    cleanText(req.body.nicNumber) || null,
                    safeDate(req.body.dateOfBirth),
                    sex || null,
                    cleanText(req.body.maritalStatus) || null,

                    cleanText(req.body.permanentAddress) || null,
                    cleanText(req.body.currentWorkingPlace) || null,
                    cleanText(req.body.officialAddress) || null,
                    cleanText(req.body.mobileNumber) || null,
                    cleanText(req.body.whatsappNumber) || null,
                    cleanText(req.body.residentialNumber) || null,
                    cleanText(req.body.officeNumber) || null,
                    emailAddress || null,

                    cleanText(req.body.slncRegistrationNumber) || null,
                    safeDate(req.body.slncRegistrationDate),
                    cleanText(req.body.designation) || null,
                    safeDate(req.body.firstAppointmentDate),
                    cleanText(req.body.firstAppointmentPlace) || null,
                    cleanText(req.body.nursingSchool) || null,
                    cleanText(req.body.batch) || null,
                    cleanText(req.body.higherEducationalQualification) || null,

                    addedBy
                ]
            );

            await createMemberFromApplication(pool, result.rows[0], {
                category: 'LT',
                joinedOn: M.today(),
                validUntil: null,
                source: 'manual'
            });

            return res.status(201).json({
                success: true,
                message: 'Member added to the directory.',
                application: applicationToAdminJson(result.rows[0])
            });
        } catch (error) {
            if (
                error &&
                error.code === '23505' &&
                error.constraint ===
                'membership_applications_membership_number_key'
            ) {
                return res.status(409).json({
                    success: false,
                    message:
                        'This membership number is already assigned to another member. Please enter a different membership number.',
                    field: 'membershipNumber'
                });
            }

            return next(error);
        }
    }
);

/*
 * Admin: deactivate an approved member (Member Directory -> Newly
 * Accepted). This is a soft flag, not a status change or a delete --
 * application_status stays 'approved' (membership_number, approval date
 * etc are all still meaningful history), the member just stops appearing
 * in the active Member Directory views and shows up in Deactivated
 * Members instead. There's no undo endpoint yet; re-approving a
 * deactivated member isn't a supported flow.
 *
 * PATCH /api/membership/admin/applications/:referenceNumber/deactivate
 */
router.patch(
    '/admin/applications/:referenceNumber/deactivate',

    requireAuth,

    async function (req, res, next) {
        try {
            const referenceNumber = normaliseReferenceNumber(
                req.params.referenceNumber
            );

            if (!referenceNumber) {
                throw validationError('Application reference number is required.');
            }

            const existingResult = await pool.query(
                'SELECT application_status, is_active FROM membership_applications WHERE reference_number = $1',
                [referenceNumber]
            );

            if (existingResult.rowCount === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Membership application not found.'
                });
            }

            const existing = existingResult.rows[0];

            if (existing.application_status !== 'approved') {
                throw validationError('Only approved members can be deactivated.');
            }

            if (!existing.is_active) {
                throw validationError('This member is already deactivated.');
            }

            const deactivatedBy = req.user && req.user.id ? req.user.id : null;

            const result = await pool.query(
                `
                    UPDATE membership_applications
                    SET is_active = FALSE,
                        deactivated_at = NOW(),
                        deactivated_by = $1,
                        updated_at = NOW()
                    WHERE reference_number = $2
                    RETURNING *
                `,
                [deactivatedBy, referenceNumber]
            );

            await pool.query(
                `UPDATE members SET is_active = FALSE, deactivated_at = NOW(),
                        deactivated_by = $1, updated_at = NOW()
                  WHERE application_id = $2`,
                [deactivatedBy, result.rows[0].id]
            );

            return res.json({
                success: true,
                message: 'Member deactivated.',
                application: applicationToAdminJson(result.rows[0])
            });
        } catch (error) {
            return next(error);
        }
    }
);

/*
 * Admin: permanently delete a membership application that never became a
 * member -- pending, rejected, or sent back for more information. Clears
 * the DB row plus its private R2 objects (payment receipt, ID photo, and
 * the legacy signature-photo column if it was ever populated). Approved
 * applications can't be deleted here -- see the /deactivate endpoint
 * above -- so an approved member is always deactivated, never erased.
 *
 * DELETE /api/membership/admin/applications/:referenceNumber
 */
router.delete(
    '/admin/applications/:referenceNumber',

    requireAuth,

    async function (req, res, next) {
        try {
            const referenceNumber = normaliseReferenceNumber(
                req.params.referenceNumber
            );

            if (!referenceNumber) {
                throw validationError('Application reference number is required.');
            }

            const existingResult = await pool.query(
                `
                    SELECT
                        application_status,
                        payment_receipt_path,
                        id_photo_path,
                        signature_photo_path
                    FROM membership_applications
                    WHERE reference_number = $1
                `,
                [referenceNumber]
            );

            if (existingResult.rowCount === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Membership application not found.'
                });
            }

            const existing = existingResult.rows[0];

            const deletableStatuses = ['pending', 'more_information_required', 'rejected'];

            if (!deletableStatuses.includes(existing.application_status)) {
                throw validationError(
                    'Only pending, more-information-required, or rejected applications can be deleted. Approved members must be deactivated instead.'
                );
            }

            const keysToDelete = [
                existing.payment_receipt_path,
                existing.id_photo_path,
                existing.signature_photo_path
            ].filter(Boolean);

            await Promise.all(
                keysToDelete.map(function (key) {
                    return deletePrivateObject(key).catch(function () {});
                })
            );

            await pool.query(
                'DELETE FROM membership_applications WHERE reference_number = $1',
                [referenceNumber]
            );

            return res.json({
                success: true,
                message: 'Membership application deleted.'
            });
        } catch (error) {
            return next(error);
        }
    }
);

/*
 * Public: check an application by its reference number OR the applicant's
 * NIC. For an NIC with several applications (reapplied after a rejection),
 * the latest one is shown.
 *
 * GET /api/membership/applications/status/:lookup
 */
router.get(
    '/applications/status/:lookup',

    membershipLookupLimiter,

    async function (req, res, next) {
        try {
            const lookup = cleanText(req.params.lookup)
                .replace(/\s/g, '')
                .toUpperCase();

            if (!lookup) {
                throw validationError(
                    'Please enter your application reference number or NIC.'
                );
            }

            const isReference = lookup.startsWith('SLNA-');

            const result = await pool.query(
                `
                    SELECT
                        reference_number,
                        membership_type,
                        application_status,
                        membership_number,
                        status_note,
                        created_at,
                        reviewed_at,
                        approved_at,
                        rejected_at
                    FROM membership_applications
                    WHERE ${isReference
                        ? 'reference_number = $1'
                        : 'UPPER(REPLACE(nic_number, \' \', \'\')) = ANY($1)'}
                    ORDER BY created_at DESC
                    LIMIT 1
                `,
                [isReference ? lookup : nicVariants(lookup)]
            );

            if (result.rowCount === 0) {
                return res.status(404).json({
                    success: false,
                    message:
                        'No membership application matches that reference number or NIC. ' +
                        'Please check it and try again.'
                });
            }

            const application = result.rows[0];

            // Once approved: the member's current number, category and
            // validity (they may have renewed or upgraded since).
            const member = application.application_status === 'approved'
                ? (await pool.query(
                    `SELECT m.membership_number, m.category, m.valid_until
                       FROM members m
                       JOIN membership_applications a ON a.id = m.application_id
                      WHERE a.reference_number = $1`,
                    [application.reference_number]
                )).rows[0]
                : null;

            return res.json({
                success: true,
                application: {
                    referenceNumber: application.reference_number,
                    membershipType: application.membership_type,
                    category: member ? member.category : (M.TYPE_TO_CATEGORY[application.membership_type] || 'LT'),
                    categoryLabel: M.CATEGORIES[member ? member.category : (M.TYPE_TO_CATEGORY[application.membership_type] || 'LT')],
                    validUntil: member ? M.toDateString(member.valid_until) : null,
                    status: application.application_status,
                    membershipNumber: member ? member.membership_number : application.membership_number,
                    statusNote: application.status_note,
                    followUp: applicantFollowUp({
                        applicationStatus: application.application_status,
                        referenceNumber: application.reference_number
                    }),
                    submittedAt: application.created_at,
                    reviewedAt: application.reviewed_at,
                    approvedAt: application.approved_at,
                    rejectedAt: application.rejected_at
                }
            });
        } catch (error) {
            return next(error);
        }
    }
);

/*
 * Public: look up a membership number using the NIC, for applicants who
 * have lost their application reference number. Only matches an approved
 * application with a membership number assigned.
 *
 * POST /api/membership/find-membership-number
 */
router.post(
    '/find-membership-number',

    membershipLookupLimiter,

    async function (req, res, next) {
        try {
            const nic = normaliseNic(req.body.nic);

            if (!nic) {
                throw validationError('NIC is required.');
            }

            // Any member (application, manual or legacy), active ones first.
            const result = await pool.query(
                `
                    SELECT full_name, membership_number, category, valid_until
                    FROM members
                    WHERE UPPER(REPLACE(nic_number, ' ', '')) = ANY($1)
                    ORDER BY is_active DESC, updated_at DESC
                    LIMIT 1
                `,
                [nicVariants(nic)]
            );

            const match = result.rows[0];

            if (!match) {
                return res.status(404).json({
                    success: false,
                    message:
                        'No approved membership was found for that NIC. ' +
                        'Please double-check it, or contact SLNA for assistance.'
                });
            }

            return res.json({
                success: true,
                fullName: match.full_name,
                membershipNumber: match.membership_number,
                category: match.category,
                categoryLabel: M.CATEGORIES[match.category],
                validUntil: M.toDateString(match.valid_until)
            });
        } catch (error) {
            return next(error);
        }
    }
);

router.get(
    '/admin/applications/:referenceNumber/id-application.pdf',
    requireAuth,
    async function (req, res, next) {
        try {
            const referenceNumber = normaliseReferenceNumber(
                req.params.referenceNumber
            );

            if (!referenceNumber) {
                throw validationError(
                    'Application reference number is required.'
                );
            }

            const result = await pool.query(
                `
                    SELECT
                        reference_number,
                        membership_number,
                        application_status,

                        full_name,
                        name_with_initials,
                        title,

                        nic_number,
                        date_of_birth,
                        sex,
                        marital_status,

                        permanent_address,
                        current_working_place,
                        official_address,

                        mobile_number,
                        whatsapp_number,
                        residential_number,
                        office_number,
                        email_address,

                        slnc_registration_number,
                        slnc_registration_date,
                        designation
                    FROM membership_applications
                    WHERE reference_number = $1::varchar
                `,
                [referenceNumber]
            );

            if (result.rowCount === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Membership application not found.'
                });
            }

            const application = result.rows[0];

            if (application.application_status !== 'approved') {
                return res.status(409).json({
                    success: false,
                    message:
                        'The ID application PDF can only be generated after membership approval.'
                });
            }

            if (!application.membership_number) {
                return res.status(409).json({
                    success: false,
                    message:
                        'A membership number must be assigned before generating the ID application PDF.'
                });
            }

            const filename = createIdApplicationFilename(
                application
            );

            res.status(200);

            res.setHeader(
                'Content-Type',
                'application/pdf'
            );

            res.setHeader(
                'Content-Disposition',
                `attachment; filename="${filename}"`
            );

            res.setHeader(
                'Cache-Control',
                'private, no-store, max-age=0'
            );

            res.setHeader(
                'X-Content-Type-Options',
                'nosniff'
            );

            const doc = new PDFDocument({
                size: 'A4',
                margins: {
                    top: 26,
                    bottom: 26,
                    left: 34,
                    right: 34
                },
                autoFirstPage: true
            });

            doc.pipe(res);

            const pageWidth = 527;
            const left = 34;
            const labelWidth = 172;
            const valueWidth = 355;

            function drawCompactField(label, value, rowHeight) {
                const currentY = doc.y;

                doc
                    .lineWidth(0.45)
                    .strokeColor('#222222')
                    .rect(left, currentY, labelWidth, rowHeight)
                    .stroke()
                    .rect(
                        left + labelWidth,
                        currentY,
                        valueWidth,
                        rowHeight
                    )
                    .stroke();

                doc
                    .font('Helvetica-Bold')
                    .fontSize(8.5)
                    .fillColor('#111111')
                    .text(label, left + 7, currentY + 8, {
                        width: labelWidth - 14
                    });

                doc
                    .font('Helvetica')
                    .fontSize(8.5)
                    .fillColor('#111111')
                    .text(pdfText(value), left + labelWidth + 7, currentY + 8, {
                        width: valueWidth - 14,
                        height: rowHeight - 12,
                        ellipsis: true
                    });

                doc.y = currentY + rowHeight;
            }

            function drawCompactTwoColumnField(
                leftLabel,
                leftValue,
                rightLabel,
                rightValue,
                rowHeight
            ) {
                const currentY = doc.y;

                const leftHalf = 263.5;
                const rightHalf = 263.5;

                const smallLabelWidth = 112;
                const smallValueWidth = leftHalf - smallLabelWidth;

                doc
                    .lineWidth(0.45)
                    .strokeColor('#222222')
                    .rect(left, currentY, smallLabelWidth, rowHeight)
                    .stroke()
                    .rect(
                        left + smallLabelWidth,
                        currentY,
                        smallValueWidth,
                        rowHeight
                    )
                    .stroke()
                    .rect(
                        left + leftHalf,
                        currentY,
                        smallLabelWidth,
                        rowHeight
                    )
                    .stroke()
                    .rect(
                        left + leftHalf + smallLabelWidth,
                        currentY,
                        rightHalf - smallLabelWidth,
                        rowHeight
                    )
                    .stroke();

                doc
                    .font('Helvetica-Bold')
                    .fontSize(8.2)
                    .fillColor('#111111')
                    .text(leftLabel, left + 6, currentY + 8, {
                        width: smallLabelWidth - 12
                    });

                doc
                    .font('Helvetica')
                    .fontSize(8.2)
                    .text(leftValue || '', left + smallLabelWidth + 6, currentY + 8, {
                        width: smallValueWidth - 12,
                        height: rowHeight - 12,
                        ellipsis: true
                    });

                doc
                    .font('Helvetica-Bold')
                    .fontSize(8.2)
                    .text(
                        rightLabel,
                        left + leftHalf + 6,
                        currentY + 8,
                        {
                            width: smallLabelWidth - 12
                        }
                    );

                doc
                    .font('Helvetica')
                    .fontSize(8.2)
                    .text(
                        rightValue || '',
                        left + leftHalf + smallLabelWidth + 6,
                        currentY + 8,
                        {
                            width: rightHalf - smallLabelWidth - 12,
                            height: rowHeight - 12,
                            ellipsis: true
                        }
                    );

                doc.y = currentY + rowHeight;
            }

            /* -------------------------------------------------------
               Association heading
            ------------------------------------------------------- */

            doc
                .font('Helvetica-Bold')
                .fontSize(16)
                .fillColor('#073f73')
                .text(
                    'The Sri Lanka Nurses Association',
                    left,
                    28,
                    {
                        width: pageWidth,
                        align: 'center'
                    }
                );

            doc
                .font('Helvetica-Bold')
                .fontSize(9.5)
                .fillColor('#073f73')
                .text(
                    '(Professional Nurses’ Association)',
                    left,
                    49,
                    {
                        width: pageWidth,
                        align: 'center'
                    }
                );

            doc
                .font('Helvetica-Oblique')
                .fontSize(7)
                .fillColor('#111111')
                .text(
                    'Member of: International Council of Nurses, Commonwealth Nurses Federation, All Ceylon Women’s Conference',
                    left,
                    66,
                    {
                        width: pageWidth,
                        align: 'center'
                    }
                );

            doc
                .font('Helvetica')
                .fontSize(7.5)
                .text(
                    'Room No 123, Nurses’ Quarters, No 93, Regent Street, Colombo 10',
                    left,
                    80,
                    {
                        width: pageWidth,
                        align: 'center'
                    }
                );

            doc
                .font('Helvetica')
                .fontSize(7.5)
                .text(
                    'Phone: +94 713 385 768   |   Web: www.slna.lk   |   Email: office@slna.lk',
                    left,
                    92,
                    {
                        width: pageWidth,
                        align: 'center'
                    }
                );

            doc
                .moveTo(left, 108)
                .lineTo(left + pageWidth, 108)
                .lineWidth(1.2)
                .strokeColor('#073f73')
                .stroke();

            doc
                .font('Helvetica-Bold')
                .fontSize(14)
                .fillColor('#111111')
                .text(
                    'ID Application Form',
                    left,
                    120,
                    {
                        width: pageWidth,
                        align: 'center'
                    }
                );

            /* -------------------------------------------------------
               Compact ID application fields
            ------------------------------------------------------- */

            doc.y = 153;

            drawCompactField(
                'Membership Number',
                application.membership_number,
                26
            );

            drawCompactField(
                'Name in Full',
                application.full_name,
                30
            );

            drawCompactField(
                'Name with Initials',
                `${pdfText(application.title)} ${pdfText(application.name_with_initials)}`.trim(),
                26
            );

            drawCompactTwoColumnField(
                'National ID Number',
                application.nic_number,
                'Date of Birth',
                formatPdfDate(application.date_of_birth),
                26
            );

            drawCompactTwoColumnField(
                'Sex',
                application.sex,
                'Marital Status',
                application.marital_status,
                26
            );

            drawCompactTwoColumnField(
                'SLNC Reg. No.',
                application.slnc_registration_number || 'N/A',
                'SLNC Reg. Date',
                application.slnc_registration_date
                    ? formatPdfDate(application.slnc_registration_date)
                    : 'N/A',
                26
            );

            drawCompactField(
                'Permanent Address',
                application.permanent_address,
                38
            );

            drawCompactField(
                'Current Working Place',
                application.current_working_place,
                28
            );

            drawCompactField(
                'Official Address',
                application.official_address,
                38
            );

            drawCompactField(
                'Designation',
                application.designation,
                28
            );

            /* -------------------------------------------------------
               Contact details: last section of the one-page form
            ------------------------------------------------------- */

            drawCompactTwoColumnField(
                'Mobile',
                application.mobile_number,
                'WhatsApp',
                application.whatsapp_number,
                27
            );

            drawCompactField(
                'Email',
                application.email_address,
                28
            );

            /* -------------------------------------------------------
               Footer
            ------------------------------------------------------- */

            doc
                .font('Helvetica')
                .fontSize(7)
                .fillColor('#555555')
                .text(
                    'Generated for SLNA administrative ID application processing. ' +
                    'The passport photograph is maintained separately.',
                    left,
                    770,
                    {
                        width: pageWidth,
                        align: 'center'
                    }
                );

            doc.end();
        } catch (error) {
            return next(error);
        }
    }
);

/*
 * Admin: download the passport-size ID photograph using an
 * SLNA-friendly file name.
 *
 * GET /api/membership/admin/applications/:referenceNumber/id-photo
 */
router.get(
    '/admin/applications/:referenceNumber/id-photo',

    requireAuth,

    async function (req, res, next) {
        try {
            const referenceNumber = normaliseReferenceNumber(
                req.params.referenceNumber
            );

            if (!referenceNumber) {
                throw validationError(
                    'Application reference number is required.'
                );
            }

            const result = await pool.query(
                `
                    SELECT
                        reference_number,
                        membership_number,
                        name_with_initials,
                        full_name,
                        application_status,

                        id_photo_path,
                        id_photo_original_name
                    FROM membership_applications
                    WHERE reference_number = $1::varchar
                `,
                [referenceNumber]
            );

            if (result.rowCount === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Membership application not found.'
                });
            }

            const application = result.rows[0];

            if (application.application_status !== 'approved') {
                return res.status(409).json({
                    success: false,
                    message:
                        'The ID photograph can only be downloaded after membership approval.'
                });
            }

            if (!application.membership_number) {
                return res.status(409).json({
                    success: false,
                    message:
                        'A membership number must be assigned before downloading the ID photograph.'
                });
            }

            if (!application.id_photo_path) {
                return res.status(404).json({
                    success: false,
                    message: 'Passport photograph is unavailable.'
                });
            }

            const photoKey = validatePrivateStorageKey(
                application.id_photo_path
            );

            if (!photoKey) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid stored photograph path.'
                });
            }

            let object;
            try {
                object = await getPrivateObject(photoKey);
            } catch (error) {
                if (isNotFoundError(error)) {
                    return res.status(404).json({
                        success: false,
                        message:
                            'The passport photograph file could not be found.'
                    });
                }
                throw error;
            }

            const filename = createIdPhotoFilename(
                application,
                application.id_photo_original_name
            );

            res.setHeader(
                'Cache-Control',
                'private, no-store, max-age=0'
            );

            res.setHeader(
                'X-Content-Type-Options',
                'nosniff'
            );

            if (object.ContentType) {
                res.setHeader('Content-Type', object.ContentType);
            }

            res.setHeader(
                'Content-Disposition',
                'attachment; filename="' + filename + '"'
            );

            return object.Body.pipe(res);
        } catch (error) {
            return next(error);
        }
    }
);

/*
 * Admin: confirm that the ID application form has been generated.
 *
 * PATCH /api/membership/admin/applications/:referenceNumber/id-application
 */
router.patch(
    '/admin/applications/:referenceNumber/id-application',

    requireAuth,

    async function (req, res, next) {
        try {
            const referenceNumber = normaliseReferenceNumber(
                req.params.referenceNumber
            );

            if (!referenceNumber) {
                throw validationError(
                    'Application reference number is required.'
                );
            }

            const result = await pool.query(
                `
                    UPDATE membership_applications
                    SET
                        id_application_status = 'created',
                        id_application_created_at = NOW(),
                        id_application_created_by = $1::bigint,
                        updated_at = NOW()
                    WHERE
                        reference_number = $2::varchar
                        AND application_status = 'approved'
                    RETURNING
                        id,
                        reference_number,
                        membership_number,
                        application_status,

                        id_application_status,
                        id_application_created_at,
                        id_application_created_by,

                        updated_at
                `,
                [
                    req.user.id,
                    referenceNumber
                ]
            );

            if (result.rowCount === 0) {
                const existing = await pool.query(
                    `
                        SELECT
                            reference_number,
                            application_status,
                            membership_number
                        FROM membership_applications
                        WHERE reference_number = $1::varchar
                    `,
                    [referenceNumber]
                );

                if (existing.rowCount === 0) {
                    return res.status(404).json({
                        success: false,
                        message: 'Membership application not found.'
                    });
                }

                return res.status(409).json({
                    success: false,
                    message:
                        'The ID application can only be confirmed for an approved membership application.'
                });
            }

            const application = result.rows[0];

            return res.json({
                success: true,
                message:
                    'ID application generation has been confirmed.',
                application: {
                    referenceNumber: application.reference_number,
                    membershipNumber: application.membership_number,
                    applicationStatus: application.application_status,
                    idApplicationStatus:
                    application.id_application_status,
                    idApplicationCreatedAt:
                    application.id_application_created_at,
                    idApplicationCreatedBy:
                    application.id_application_created_by,
                    updatedAt: application.updated_at
                }
            });
        } catch (error) {
            return next(error);
        }
    }
);

/*
 * Admin: stream one protected private application document.
 *
 * GET /api/membership/admin/applications/:referenceNumber/files/receipt
 * GET /api/membership/admin/applications/:referenceNumber/files/photo
 */
router.get(
    '/admin/applications/:referenceNumber/files/:fileType',

    requireAuth,

    async function (req, res, next) {
        try {
            const referenceNumber = normaliseReferenceNumber(
                req.params.referenceNumber
            );

            const fileType = cleanText(
                req.params.fileType
            ).toLowerCase();

            const documentColumns = {
                receipt: {
                    pathColumn: 'payment_receipt_path',
                    originalNameColumn:
                        'payment_receipt_original_name'
                },

                photo: {
                    pathColumn: 'id_photo_path',
                    originalNameColumn:
                        'id_photo_original_name'
                }
            };

            const documentConfig = documentColumns[fileType];

            if (!referenceNumber) {
                throw validationError(
                    'Application reference number is required.'
                );
            }

            if (!documentConfig) {
                throw validationError(
                    'Invalid protected document type.'
                );
            }

            /*
             * The column name comes only from our fixed documentColumns map.
             * It is never passed by the user directly, so this query remains safe.
             */
            const result = await pool.query(
                `
                    SELECT
                        ${documentConfig.pathColumn} AS storage_key,
                        ${documentConfig.originalNameColumn} AS original_name
                    FROM membership_applications
                    WHERE reference_number = $1
                `,
                [referenceNumber]
            );

            if (result.rowCount === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Membership application not found.'
                });
            }

            const document = result.rows[0];

            if (!document.storage_key) {
                return res.status(404).json({
                    success: false,
                    message: 'The requested document is unavailable.'
                });
            }

            const storageKey = validatePrivateStorageKey(
                document.storage_key
            );

            if (!storageKey) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid stored document path.'
                });
            }

            let object;
            try {
                object = await getPrivateObject(storageKey);
            } catch (error) {
                if (isNotFoundError(error)) {
                    return res.status(404).json({
                        success: false,
                        message:
                            'The requested document file could not be found.'
                    });
                }
                throw error;
            }

            res.setHeader(
                'Cache-Control',
                'private, no-store, max-age=0'
            );

            res.setHeader(
                'X-Content-Type-Options',
                'nosniff'
            );

            if (object.ContentType) {
                res.setHeader('Content-Type', object.ContentType);
            }

            res.setHeader(
                'Content-Disposition',
                'inline; filename="' +
                    safeOriginalFilename(document.original_name) +
                    '"'
            );

            return object.Body.pipe(res);
        } catch (error) {
            return next(error);
        }
    }
);

router.use(function (error, req, res, next) {
    if (error instanceof multer.MulterError) {
        if (error.code === 'LIMIT_FILE_SIZE') {
            return res.status(400).json({
                success: false,
                message: 'Each uploaded file must be 5 MB or smaller.'
            });
        }

        return res.status(400).json({
            success: false,
            message: 'There was a problem uploading the application files.'
        });
    }

    if (error.message === 'Unexpected upload field.') {
        return res.status(400).json({
            success: false,
            message: 'An unexpected file field was submitted.'
        });
    }

    if (
        error.message &&
        error.message.startsWith('Invalid file type')
    ) {
        return res.status(400).json({
            success: false,
            message: error.message
        });
    }

    return next(error);
});

module.exports = router;