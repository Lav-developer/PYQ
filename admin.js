// Initialize Firebase
const firebaseConfig = {
    apiKey: "AIzaSyBRlsk-knQs-AMlaTFxlneBMTwlSfwyFaQ",
    authDomain: "dsmnru-data.firebaseapp.com",
    projectId: "dsmnru-data",
    storageBucket: "dsmnru-data.firebasestorage.app",
    messagingSenderId: "62250453477",
    appId: "1:62250453477:web:087c07403e4fead220470c",
    measurementId: "G-VL6V3T96YX"
};

firebase.initializeApp(firebaseConfig);

const auth = firebase.auth();
const db = firebase.firestore();
const storage = firebase.storage();
let allData = { pyqs: [], users: [], pendingUploads: [], contributors: [], feedback: [] };

// The signed-in admin (set in onAuthStateChanged after the rules-based admin
// check). Required before any submission review action.
let currentAdmin = null;

// ===== API CACHE INVALIDATION (Cloudflare Worker) =====
const API_BASE_URL = (function () {
    const raw = (typeof window.DSMNRU_API_URL !== 'undefined' && window.DSMNRU_API_URL)
        ? String(window.DSMNRU_API_URL).trim()
        : '';

    if (!raw) return 'https://dsmnru-pyq-api.kush210431-cloudflare.workers.dev/api';

    const trimmed = raw.replace(/\/+$/, '');
    return /\/api$/i.test(trimmed) ? trimmed : trimmed + '/api';
})();

function clearLocalContributorsCache() {
    try {
        if (typeof localStorage !== 'undefined') {
            const key = (window.DSMNRUPoints && window.DSMNRUPoints.CACHE_KEYS && window.DSMNRUPoints.CACHE_KEYS.CONTRIBUTORS)
                || 'dsmnru_cache_contributors_v1';
            localStorage.removeItem(key);
        }
    } catch (e) {}
}

async function purgeContributorsEdgeCache() {
    clearLocalContributorsCache();
    try {
        const user = auth && auth.currentUser;
        if (!user || typeof user.getIdToken !== 'function' || typeof fetch !== 'function') return false;
        const idToken = await user.getIdToken();
        const resp = await fetch(API_BASE_URL + '/admin/cache/purge', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${idToken}`
            },
            body: JSON.stringify({ paths: ['/api/contributors'] })
        });
        return Boolean(resp && resp.ok);
    } catch (err) {
        console.warn('Contributor edge cache purge skipped:', err && err.message);
        return false;
    }
}

async function invalidateApiCache() {
    // Content changed — invalidate duplicate matching index & local contributor cache.
    clearLocalContributorsCache();
    if (typeof invalidateDuplicateIndex === 'function') {
        invalidateDuplicateIndex();
    }

    try {
        const user = auth.currentUser;

        if (!user) {
            console.warn('Cache invalidation skipped — admin is not signed in');
            return false;
        }

        // Force-refresh the Firebase ID token so newly-added custom
        // claims such as admin:true are included. The Worker independently
        // verifies issuer, audience, signature, and the admin claim.
        const idToken = await user.getIdToken(true);

        const response = await fetch(API_BASE_URL + '/invalidate', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${idToken}`
            }
        });

        if (response.ok) {
            console.log('API cache invalidated');
            return true;
        }

        console.warn(
            'Cache invalidation failed:',
            response.status,
            await response.text()
        );
        return false;
    } catch (error) {
        console.warn('Cache invalidation error:', error);
        return false;
    }
}
/**
 * Checks if a user is an admin by attempting to read a document
 * that only admins have access to, based on Firestore security rules.
 * This avoids exposing the admin email on the client-side.
 * @param {firebase.User} user The user to check.
 * @returns {Promise<boolean>} A promise that resolves to true if the user is an admin, false otherwise.
 */
async function isAdminUser(user) {
    if (!user) {
        return false;
    }
    try {
        // Attempt to read a document that is admin-only according to security rules.
        // We use a non-existent doc to minimize data transfer.
        await db.collection('pendingUploads').limit(1).get(); // Check read permission on the collection
        return true; // Read succeeded, user is an admin.
    } catch (error) {
        // A "permission-denied" error is expected for non-admins.
        if (error.code === 'permission-denied') {
            return false; // Read failed, user is not an admin.
        }
        // For other errors (e.g., network), log it and deny access.
        console.error('Admin check failed with unexpected error:', error);
        return false;
    }
}

function updateCsvWidgetVisibility(user) {
    const csvWidget = document.getElementById('csvWidget');
    if (!csvWidget) {
        return;
    }

    // This function is now async, so we need to handle the promise.
    isAdminUser(user).then(isAdmin => {
        csvWidget.style.display = isAdmin ? 'flex' : 'none';
        csvWidget.setAttribute('aria-hidden', isAdmin ? 'false' : 'true');
    });
}

document.addEventListener('DOMContentLoaded', function() {
    setupSectionCollapseBehavior();
    updateCsvWidgetVisibility(null);

    // Load courses.json and populate admin selects
    fetchAdminCoursesJson();

    // Auth state listener
    auth.onAuthStateChanged(async (user) => {
        if (user) {
            const isUserAdmin = await isAdminUser(user);
            if (!isUserAdmin) {
                auth.signOut();
                updateCsvWidgetVisibility(null);
                document.getElementById('loginError').textContent = 'You do not have admin access.';
                document.getElementById('loginError').style.display = 'block';
                document.getElementById('loginSection').style.display = 'block';
                document.getElementById('adminSection').style.display = 'none';
                return; // Stop execution for non-admins
            }
            // User is signed in
            currentAdmin = user;
            updateCsvWidgetVisibility(user);
            document.getElementById('loginSection').style.display = 'none';
            document.getElementById('adminSection').style.display = 'block';
            setAdminIdentity(user);
            loadData();
            showAdminView(window.location.hash.replace('#', '') || 'dashboard');
        } else {
            // User is signed out
            currentAdmin = null;
            updateCsvWidgetVisibility(null);
            resetLazyLoadState();
            document.getElementById('loginSection').style.display = 'block';
            document.getElementById('adminSection').style.display = 'none';
        }
    });

    // Login form
    document.getElementById('loginForm').addEventListener('submit', function(e) {
        e.preventDefault();
        const email = document.getElementById('email').value;
        const password = document.getElementById('password').value;
        const errorDiv = document.getElementById('loginError');

        auth.signInWithEmailAndPassword(email, password)
            .then(() => {
                errorDiv.style.display = 'none';
            })
            .catch(error => {
                errorDiv.textContent = error.message;
                errorDiv.style.display = 'block';
            });
    });

    // Logout
    document.getElementById('logoutBtn').addEventListener('click', function() {
        auth.signOut();
    });

    // Generate sitemap button
    // const genBtn = document.getElementById('generateSitemapBtn');
    // if (genBtn) {
    //     genBtn.addEventListener('click', function() {
    //         if (!auth.currentUser) {
    //             alert('You must be signed in to generate the sitemap.');
    //             return;
    //         }
    //         generateSitemap();
    //     });
    // }

    // Add PYQ form
    document.getElementById('addPyqForm').addEventListener('submit', async function(e) {
        e.preventDefault();
        const type = DSMNRUDocumentTypes.validate(document.getElementById('pyqDocumentType').value);
        if (type !== 'pyq') {
            const title = document.getElementById('pyqTitle').value.trim();
            const file = document.getElementById('pyqFile').value.trim();
            if (!title || !file) { alert('Title and file URL are required.'); return; }
            addItem('pyqs', {
                type, title, file, file2: document.getElementById('pyqFile2').value.trim(),
                description: document.getElementById('pyqDescription').value.trim(),
                views: 0, createdAt: firebase.firestore.FieldValue.serverTimestamp()
            });
            this.reset();
            updateDocumentTypeFields('pyq');
            return;
        }
        const course = document.getElementById('pyqCourse').value.trim();
        const semester = document.getElementById('pyqSemester').value.trim();
        const subject = document.getElementById('pyqSubject').value.trim();
        const session = document.getElementById('pyqSession').value.trim();
        const branch = document.getElementById('pyqBranch').value.trim();
        const file = document.getElementById('pyqFile').value;
        const file2 = document.getElementById('pyqFile2').value.trim();

        if (!course || !semester || !subject || !session || !file) {
            alert('Please fill in course, semester, subject, session, and file URL.');
            return;
        }

        let currentSubject = subject;
        let title = buildPyqTitle(course, branch, semester, currentSubject, session);
        let duplicateExists = await pyqTitleExists(title);

        if (duplicateExists === null) {
            return;
        }

        while (duplicateExists) {
            const shouldRename = confirm(
                `A PYQ with this title already exists:\n\n${title}\n\nDo you want to provide another subject name?`
            );

            if (!shouldRename) {
                return;
            }

            const alternativeSubject = prompt('Enter another subject name for this PYQ:', currentSubject);
            if (alternativeSubject === null) {
                return;
            }

            currentSubject = alternativeSubject.trim();
            if (!currentSubject) {
                alert('Subject name cannot be empty.');
                continue;
            }

            title = buildPyqTitle(course, branch, semester, currentSubject, session);

            duplicateExists = await pyqTitleExists(title);
            if (duplicateExists === null) {
                return;
            }
        }

        addItem('pyqs', {
            type,
            title,
            file,
            file2: file2 || '',
            course,
            semester,
            subject: currentSubject,
            session,
            branch: branch || '',
            description: buildPyqDescription(title),
            views: 0,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        this.reset();
    });

    const csvImportForm = document.getElementById('csvImportForm');
    if (csvImportForm) {
        csvImportForm.addEventListener('submit', async function(e) {
            e.preventDefault();

            if (csvImportForm.dataset.importing === 'true') return;
            const collectionSelect = document.getElementById('csvImportCollection');
            const fileInput = document.getElementById('csvImportFile');
            const selectedCollection = collectionSelect ? collectionSelect.value.trim() : '';
            const csvFile = fileInput && fileInput.files ? fileInput.files[0] : null;

            if (!selectedCollection) {
                alert('Please select a collection to import into.');
                return;
            }

            if (!csvFile) {
                alert('Please choose a CSV file.');
                return;
            }

            if (!window.Papa) {
                alert('CSV parser is not available right now. Please reload the page and try again.');
                return;
            }

            const submitButton = csvImportForm.querySelector('[type="submit"]');
            csvImportForm.dataset.importing = 'true';
            if (submitButton) submitButton.disabled = true;
            try {
                const csvText = await readFileAsText(csvFile);
                const parsed = window.Papa.parse(csvText, {
                    header: true,
                    skipEmptyLines: true,
                    transformHeader: header => header.trim()
                });

                if (parsed.errors && parsed.errors.length) {
                    throw new Error(parsed.errors[0].message || 'Unable to parse CSV.');
                }

                const rows = Array.isArray(parsed.data) ? parsed.data : [];
                if (!rows.length) {
                    alert('No rows found in the CSV file.');
                    return;
                }

                const result = await importCsvRows(rows, selectedCollection);
                try {
                    await refreshCollectionAfterCsvImport(selectedCollection);
                } catch (error) {
                    console.warn('Import saved, but admin list refresh failed:', error);
                    result.warnings.push('Reload the admin list to see saved changes.');
                }
                csvImportForm.reset();
                alert(`CSV import ${result.error ? 'stopped' : 'complete'}. Added ${result.addedCount}, updated ${result.updatedCount}, skipped ${result.skippedCount}.`
                    + (result.error ? '\nSome writes failed: ' + result.error.message : '')
                    + (result.warnings.length ? '\n' + result.warnings.join('\n') : ''));

            } catch (error) {
                console.error('Error importing CSV:', error);
                alert('Error importing CSV: ' + (error && error.message ? error.message : 'Please try again.'));
            } finally {
                delete csvImportForm.dataset.importing;
                if (submitButton) submitButton.disabled = false;
            }
        });
    }

    // Edit PYQ form submit handler — now supports id (from editPyqById) or old index
    const editForm = document.getElementById('editForm');
    if (editForm) {
        editForm.addEventListener('submit', function(e) {
            e.preventDefault();
            const type = document.getElementById('editType').value;
            const rawIndex = document.getElementById('editIndex').value;
            const title = document.getElementById('editTitle').value.trim();
            const file = document.getElementById('editFile').value.trim();
            const file2 = document.getElementById('editFile2').value.trim();
            
            if (!title || !file) {
                alert('Title and File URL are required.');
                return;
            }

            // rawIndex may be an id (string) or old numeric index
            let idx = parseInt(rawIndex);
            // The current modal passes an opaque ID, including numeric IDs
            // from CSV restores. Only old callers may pass an array index.
            let isId = document.getElementById('editIndex').dataset.reference === 'id'
                || isNaN(idx) || String(rawIndex).length > 6 || allData[type] && !allData[type][idx];
            if (isId) {
                // find by id
                const id = String(rawIndex).trim();
                idx = allData[type].findIndex(p => p.id === id);
                if (idx === -1) { alert('Item not found (maybe deleted). Refresh.'); return; }
            }
            if (type === 'pyqs') {
                const documentType = DSMNRUDocumentTypes.validate(document.getElementById('editDocumentType').value);
                const metadata = {};
                for (const field of ['Course', 'Semester', 'Subject', 'Session', 'Branch']) {
                    metadata[field.toLowerCase()] = document.getElementById('edit' + field).value.trim();
                }
                editItem(type, idx, { title, file, file2: file2 || '', type: documentType,
                    description: document.getElementById('editDescription').value.trim(), ...metadata });
            } else {
                editItem(type, idx, { title, file });
            }
            
            bootstrap.Modal.getInstance(document.getElementById('editModal')).hide();
        });
    }

});

// Admin: load courses.json and populate course select(s)
let adminCoursesList = [];
function fetchAdminCoursesJson() {
    fetch('courses.json')
        .then(res => {
            if (!res.ok) throw new Error('Unable to load courses.json');
            return res.json();
        })
        .then(data => {
            // courses.json has structure { courses: [...] }
            if (data && Array.isArray(data.courses)) {
                adminCoursesList = data.courses;
                populateAdminCourseSelects();
            }
        })
        .catch(err => {
            console.warn('admin: courses.json not loaded:', err.message);
        });
}

function populateAdminCourseSelects() {
    const select = document.getElementById('pyqCourse');
    if (!select) return;

    if (!adminCoursesList || !adminCoursesList.length) return;
    
    // Clear and rebuild options
    select.innerHTML = '';
    
    // Add placeholder option
    const placeholderOption = document.createElement('option');
    placeholderOption.value = '';
    placeholderOption.disabled = true;
    placeholderOption.selected = true;
    placeholderOption.textContent = 'Select course';
    select.appendChild(placeholderOption);
    
    // Add courses from courses.json
    adminCoursesList.forEach(course => {
        const label = typeof course === 'string' ? course : (course.name || course.label || '');
        if (!label) return;
        const opt = document.createElement('option');
        opt.value = label;
        opt.textContent = label;
        select.appendChild(opt);
    });
}

function setupSectionCollapseBehavior() {
    const adminSection = document.getElementById('adminSection');
    if (!adminSection || !window.bootstrap || !window.bootstrap.Collapse) {
        return;
    }

    const collapses = Array.from(adminSection.querySelectorAll('.section-card .collapse'));
    collapses.forEach(currentCollapse => {
        currentCollapse.addEventListener('show.bs.collapse', function() {
            collapses.forEach(otherCollapse => {
                if (otherCollapse === currentCollapse || !otherCollapse.classList.contains('show')) {
                    return;
                }

                window.bootstrap.Collapse.getOrCreateInstance(otherCollapse, { toggle: false }).hide();
            });
        });
    });
}

function loadData() {
    // Lazy: no server calls on login — each section fetches only when expanded.
    // This saves 50K reads + keeps admin snappy. Hero counts start at 0 and update as you open sections.
    updateDashboardStats();
    // Optional: show hint that counts are lazy
    ['pyqsCount','pendingCount','usersCount','contributorsCount','feedbackCount'].forEach(id => {
        const el = document.getElementById(id);
        if (el && el.textContent === '0') el.title = 'Click a section below to load — 0 reads until you expand';
    });
}

function resetLazyLoadState() {
    pyqsLoaded = false;
    pendingLoaded = false;
    usersLoaded = false;
    contributorsLoaded = false;
    feedbackLoaded = false;
    dashboardOverviewRequested = false;
    rewardsLoaded = false;
    knownPyqTotal = null;
    currentAdminView = null;
    closeAdminSidebar();
}

// function generateSitemap() {
//     // Build sitemap XML from allData
//     try {
//         const baseUrl = 'https://dsmnru-pyq.netlify.app/';
//         const urls = [];

//         // Add homepage
//         urls.push({ loc: baseUrl, priority: 1.0, changefreq: 'daily' });

//         // Add index.html explicitly
//         urls.push({ loc: baseUrl + 'index.html', priority: 0.9, changefreq: 'daily' });

//         // Add each PYQ file URL if present
//         allData.pyqs.forEach(item => {
//             if (item.file) urls.push({ loc: item.file, priority: 0.8, changefreq: 'monthly' });
//         });

//         const xmlParts = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'];
//         urls.forEach(u => {
//             xmlParts.push('  <url>');
//             xmlParts.push(`    <loc>${escapeXml(u.loc)}</loc>`);
//             if (u.changefreq) xmlParts.push(`    <changefreq>${u.changefreq}</changefreq>`);
//             if (u.priority !== undefined) xmlParts.push(`    <priority>${u.priority.toFixed(2)}</priority>`);
//             xmlParts.push('  </url>');
//         });
//         xmlParts.push('</urlset>');
//         const sitemapXml = xmlParts.join('\n');

//         // Download as file instead of uploading to Firebase
//         const blob = new Blob([sitemapXml], { type: 'application/xml' });
//         const url = URL.createObjectURL(blob);
//         const link = document.createElement('a');
//         link.href = url;
//         link.download = 'sitemap.xml';
//         document.body.appendChild(link);
//         link.click();
//         document.body.removeChild(link);
//         URL.revokeObjectURL(url);

//         updateSitemapStatus('done', 'sitemap.xml');
//         alert(`✓ Sitemap generated successfully!\n\nGenerated ${urls.length} URLs:\n- Homepage\n- ${allData.pyqs.length} PYQ items\n\nFile downloaded as sitemap.xml`);
//     } catch (err) {
//         console.error('Error generating sitemap:', err);
//         updateSitemapStatus('error');
//         alert('Error generating sitemap: ' + err.message);
//     }
// }

function escapeXml(unsafe) {
    return (unsafe || '').replace(/[<>&'\"]/g, function(c) {
        switch (c) {
            case '<': return '&lt;';
            case '>': return '&gt;';
            case '&': return '&amp;';
            case "'": return '&apos;';
            case '"': return '&quot;';
        }
    });
}

// function updateSitemapStatus(state, url) {
//     const container = document.getElementById('sitemapStatus');
//     const msg = document.getElementById('sitemapMessage');
//     const link = document.getElementById('sitemapUrl');
//     if (!container || !msg || !link) return;
//     if (state === 'ready') {
//         container.style.display = 'none';
//     } else if (state === 'uploading') {
//         container.style.display = 'block';
//         msg.textContent = 'Generating sitemap and uploading...';
//         link.style.display = 'none';
//     } else if (state === 'done') {
//         container.style.display = 'block';
//         msg.textContent = 'Sitemap uploaded. Public URL:';
//         link.href = url;
//         link.textContent = url;
//         link.style.display = 'block';
//     } else if (state === 'error') {
//         container.style.display = 'block';
//         msg.textContent = 'Error generating sitemap. See console.';
//         link.style.display = 'none';
//     }
// }

function renderLists() {
    renderPyqs();
    renderUsers();
    updateDashboardStats();
}

function updateDashboardStats() {
    const setCount = (id, value) => {
        const element = document.getElementById(id);
        if (element) {
            element.textContent = value;
        }
    };

    // `allData.pendingUploads` holds every submission (pending + reviewed);
    // the hero/header counts still mean "waiting for review".
    const counts = getSubmissionCounts();

    // Until a collection has been opened we show "—" (or the Worker API total
    // for PYQs, which costs no Firestore reads) instead of a misleading 0.
    const pyqTotal = pyqsLoaded ? allData.pyqs.length : (knownPyqTotal === null ? '—' : knownPyqTotal);
    setCount('pyqsCount', pyqTotal);
    setCount('pyqsHeaderCount', pyqTotal);
    setCount('usersCount', usersLoaded ? allData.users.length : '—');
    setCount('usersHeaderCount', usersLoaded ? allData.users.length : '—');
    setCount('pendingCount', counts.pending);
    setCount('pendingHeaderCount', counts.pending);
    setCount('submissionPendingCount', counts.pending);
    setCount('submissionApprovedCount', counts.approved);
    setCount('submissionRejectedCount', counts.rejected);
    setCount('contributorsCount', contributorsLoaded ? allData.contributors.length : '—');
    setCount('contributorsHeaderCount', contributorsLoaded ? allData.contributors.length : '—');

    // Sidebar badges: pending submissions and (once loaded) feedback.
    setNavBadge('navPendingBadge', counts.pending);
    setNavBadge('navFeedbackBadge', allData.feedback ? allData.feedback.length : 0);

    // Update feedback count if available
    const feedbackCountElement = document.getElementById('feedbackCount');
    if (feedbackCountElement) {
        feedbackCountElement.textContent = feedbackLoaded ? allData.feedback.length : '—';
    }
    const feedbackHeader = document.getElementById('feedbackHeaderCount');
    if (feedbackHeader) feedbackHeader.textContent = feedbackLoaded ? allData.feedback.length : '0';

    if (typeof updateStatLoadButtons === 'function') updateStatLoadButtons();
}

// Convert any Firestore value into a CSV-safe string (timestamps, arrays, objects)
function csvCellValue(value) {
    if (value === null || value === undefined) return '';
    if (typeof value.toDate === 'function') {
        try { return value.toDate().toISOString(); } catch (e) { return String(value); }
    }
    if (Array.isArray(value)) return value.map(v => csvCellValue(v)).join('; ');
    if (typeof value === 'object') {
        try { return JSON.stringify(value); } catch (e) { return String(value); }
    }
    return String(value);
}

function buildCsvContent(rows, columns) {
    const escapeCsv = value => {
        const text = csvCellValue(value);
        return `"${text.replace(/"/g, '""')}"`;
    };

    const header = columns.join(',');
    const lines = rows.map(row => columns.map(column => escapeCsv(row[column])).join(','));
    return [header, ...lines].join('\n');
}

function normalizeCsvText(value) {
    return (value === undefined || value === null ? '' : String(value)).trim();
}

function normalizeCsvRow(row) {
    const normalized = {};
    Object.entries(row || {}).forEach(([key, value]) => {
        const normalizedKey = key.toLowerCase().trim().replace(/[^a-z0-9]+/g, '');
        normalized[normalizedKey] = normalizeCsvText(value);
    });
    return normalized;
}

/** One logical import, including mixed-collection restores and partial writes.
 * Never route rows through addItem/editItem (they invalidate individually).
 * Duplicate IDs are applied sequentially: the last valid row wins.
 */
async function importCsvRows(rows, selectedCollection) {
    const result = { addedCount: 0, updatedCount: 0, skippedCount: 0, warnings: [], error: null };
    let publicDataChanged = false;
    try {
        for (const [index, row] of rows.entries()) {
            const normalized = normalizeCsvRow(row);
            const collection = normalizeCsvText(normalized.collection) || selectedCollection;
            const id = normalizeCsvText(normalized.id);
            const payload = buildCsvImportPayload(normalized);
            if (!collection || !Object.keys(payload).length) { result.skippedCount++; continue; }
            if (collection === 'pyqs') {
                try { payload.type = DSMNRUDocumentTypes.validate(payload.type); }
                catch (error) {
                    result.skippedCount++;
                    result.warnings.push(`Row ${index + 2}: ${error.message}`);
                    continue;
                }
                // Legacy backups and partial updates need not have PYQ-only
                // metadata. New records still need a title and a file.
                if (!id && (!payload.title || !(payload.file || payload.file2))) {
                    result.skippedCount++;
                    result.warnings.push(`Row ${index + 2}: a new document needs a title and file URL.`);
                    continue;
                }
                if (id) {
                    // Read the actual record, not the lazily loaded admin list:
                    // preserve its canonical base even when the CSV edits title.
                    const snapshot = await db.collection(collection).doc(id).get();
                    const existing = snapshot.exists ? snapshot.data() : null;
                    if (!existing && (!payload.title || !(payload.file || payload.file2))) {
                        result.skippedCount++;
                        result.warnings.push(`Row ${index + 2}: a new ID needs a title and file URL.`);
                        continue;
                    }
                    payload.slug = existing && isPersistentPyqSlug(existing.slug)
                        ? existing.slug
                        : existing && existing.title
                            ? createPersistentPyqSlug(existing.title)
                            : isPersistentPyqSlug(payload.slug) ? payload.slug : createPersistentPyqSlug(payload.title);
                } else if (!isPersistentPyqSlug(payload.slug)) {
                    payload.slug = createPersistentPyqSlug(payload.title);
                }
            }
            if (id) {
                await db.collection(collection).doc(id).set(payload, { merge: true });
                result.updatedCount++;
            } else {
                await db.collection(collection).add(payload);
                result.addedCount++;
            }
            if (collection === 'pyqs' || collection === 'contributors') publicDataChanged = true;
        }
    } catch (error) {
        console.error('CSV writes stopped; earlier writes remain saved:', error);
        result.error = error;
    } finally {
        if (publicDataChanged && !await invalidateApiCache()) {
            result.warnings.push('Saved changes are in Firestore, but public search/index refresh may be delayed. Retry Refresh Public Cache in Settings.');
        }
    }
    return result;
}

function buildCsvImportPayload(row) {
    const payload = {};
    const aliases = {
        title: 'title',
        ispublished: 'isPublished',
        ispublic: 'isPublic',
        accesslevel: 'accessLevel',
        server1: 'file',
        file: 'file',
        fileurl: 'file',
        file1: 'file',
        server2: 'file2',
        file2: 'file2',
        file2url: 'file2',
        course: 'course',
        semester: 'semester',
        session: 'session',
        subject: 'subject',
        branch: 'branch',
        name: 'name',
        role: 'role',
        avatar: 'avatar',
        email: 'email',
        phone: 'phone',
        uid: 'uid',
        status: 'status',
        downloadurl: 'downloadUrl',
        studentname: 'studentName',
        filename: 'fileName',
        createdat: 'createdAt',
        uploadedat: 'uploadedAt',
        signupname: 'signupName',
        signupemail: 'signupEmail',
        signupcourse: 'signupCourse'
    };

    Object.entries(row || {}).forEach(([key, value]) => {
        if (!value) {
            return;
        }

        const mappedKey = aliases[key] || key;
        if (mappedKey === 'collection' || mappedKey === 'id') {
            return;
        }

        // CSV has no scalar types. Restore only known visibility/access
        // fields explicitly; global Papa dynamicTyping would corrupt opaque
        // IDs and other strings. Never use Boolean('false'), which is true.
        if (CSV_VISIBILITY_FIELDS.includes(mappedKey) || mappedKey === 'status') {
            const scalar = String(value).trim().toLowerCase();
            if (scalar === 'true' || scalar === 'false') {
                payload[mappedKey] = scalar === 'true';
                return;
            }
            if (scalar === '0' || scalar === '1') {
                payload[mappedKey] = Number(scalar);
                return;
            }
        }
        payload[mappedKey] = value;
    });

    return payload;
}

function readFileAsText(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = function() {
            resolve(reader.result || '');
        };
        reader.onerror = function() {
            reject(new Error('Unable to read the CSV file.'));
        };
        reader.readAsText(file);
    });
}

async function refreshCollectionAfterCsvImport(collectionName) {
    if (collectionName === 'pyqs') {
        const snapshot = await db.collection('pyqs').get();
        allData.pyqs = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        renderLists();
        return;
    }

    if (collectionName === 'contributors') {
        const snapshot = await db.collection('contributors').orderBy('name').get();
        allData.contributors = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        renderLists();
        return;
    }

    if (collectionName === 'users') {
        const snapshot = await db.collection('users').orderBy('createdAt', 'desc').get();
        allData.users = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        renderLists();
        return;
    }

    if (collectionName === 'pendingUploads') {
        // Review queue now holds every submission (pending + reviewed).
        loadPendingUploads();
        renderLists();
    }
}

function downloadCsvFile(fileName, csvContent) {
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}

function normalizeStoredLink(value) {
    const text = (value === undefined || value === null) ? '' : String(value).trim();
    return text && text.toLowerCase() !== 'null' ? text : '';
}

async function loadCollectionSnapshot(collectionName) {
    const snapshot = await db.collection(collectionName).get();
    return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
}

// All collections included in the CSV backup (order = order in the file)
const CSV_BACKUP_COLLECTIONS = ['pyqs', 'contributors', 'users', 'pendingUploads', 'feedback', 'comments'];

// Preserve restrictions during backup/restore; an omitted visibility flag
// must never turn a newly restored document into a public record.
const CSV_VISIBILITY_FIELDS = ['published', 'isPublished', 'public', 'isPublic',
    'draft', 'private', 'unpublished', 'archived', 'deleted', 'visibility', 'access', 'accessLevel'];

// Every field used by any collection — nothing gets silently dropped
const CSV_BACKUP_COLUMNS = [
    'collection', 'id', 'name', 'title', 'slug', 'Server 1', 'Server 2', 'course', 'semester',
    'session', 'subject', 'branch', 'description', 'views', 'status', 'type', 'details',
    'text', 'paperId', 'userName', 'userEmail', 'downloadUrl', 'studentName',
    'studentCourse', 'studentEmail', 'userId', 'fileName', 'fileSize', 'email', 'phone',
    'role', 'avatar', 'uid', 'createdAt', 'uploadedAt', ...CSV_VISIBILITY_FIELDS
];

// Flatten one Firestore doc into a full backup row
function buildCsvBackupRow(collection, doc) {
    return {
        ...Object.fromEntries(CSV_VISIBILITY_FIELDS.map(field => [field, doc[field] ?? ''])),
        collection: collection,
        id: doc.id || doc.uid || '',
        name: doc.name || doc.signupName || '',
        title: doc.title || '',
        slug: doc.slug || '',
        'Server 1': doc.file || doc.server1 || '',
        'Server 2': doc.file2 || doc.server2 || '',
        course: doc.course || doc.signupCourse || '',
        semester: doc.semester || '',
        session: doc.session || '',
        subject: doc.subject || '',
        branch: doc.branch || '',
        description: doc.description || '',
        views: doc.views !== undefined && doc.views !== null ? doc.views : '',
        status: doc.status ?? '',
        type: collection === 'pyqs' ? DSMNRUDocumentTypes.read(doc.type) : doc.type || '',
        details: doc.details || '',
        text: doc.text || '',
        paperId: doc.paperId || '',
        userName: doc.userName || '',
        userEmail: doc.userEmail || '',
        downloadUrl: doc.downloadUrl || '',
        studentName: doc.studentName || '',
        studentCourse: doc.studentCourse || '',
        studentEmail: doc.studentEmail || '',
        userId: doc.userId || '',
        fileName: doc.fileName || '',
        fileSize: doc.fileSize || '',
        email: doc.email || doc.signupEmail || '',
        phone: doc.phone || '',
        role: doc.role || '',
        avatar: doc.avatar || '',
        uid: doc.uid || '',
        createdAt: doc.createdAt || '',
        uploadedAt: doc.uploadedAt || ''
    };
}

async function downloadAllCsvBackup() {
    try {
        // Always fetch fresh, complete snapshots — cached `allData` may be unloaded
        // (lazy sections) or filtered (e.g. pendingUploads only holds status=='pending').
        const results = await Promise.all(CSV_BACKUP_COLLECTIONS.map(name =>
            loadCollectionSnapshot(name).catch(err => {
                console.warn('CSV backup: could not read "' + name + '":', err.message);
                return null; // null = permission/read failure, [] = empty collection
            })
        ));

        const allRows = [];
        const summary = [];
        const failed = [];
        CSV_BACKUP_COLLECTIONS.forEach((name, i) => {
            const docs = results[i];
            if (docs === null) {
                failed.push(name);
                return;
            }
            docs.forEach(doc => allRows.push(buildCsvBackupRow(name, doc)));
            summary.push(name + ': ' + docs.length);
        });

        if (!allRows.length && failed.length) {
            alert('CSV backup failed — could not read: ' + failed.join(', ') + '. Make sure you are logged in as admin.');
            return;
        }

        const csv = buildCsvContent(allRows, CSV_BACKUP_COLUMNS);
        downloadCsvFile('database-backup.csv', csv);
        alert(
            'CSV backup downloaded.\n\n' + summary.join('\n') +
            (failed.length ? '\n\nCould not read (skipped): ' + failed.join(', ') : '') +
            '\n\nTotal rows: ' + allRows.length
        );
    } catch (error) {
        console.error('Error generating CSV backup:', error);
        alert('Failed to generate CSV backup: ' + error.message);
    }
}

window.downloadAllCsvBackup = downloadAllCsvBackup;

function escapeHtml(value) {
    return (value || '')
        .toString()
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function copyToClipboard(text) {
    const value = (text || '').toString();
    if (!value) {
        alert('Nothing to copy.');
        return;
    }

    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(value)
            .then(() => alert('Copied to clipboard.'))
            .catch(() => fallbackCopy(value));
        return;
    }

    fallbackCopy(value);
}

function fallbackCopy(value) {
    const tempInput = document.createElement('input');
    tempInput.value = value;
    document.body.appendChild(tempInput);
    tempInput.select();
    document.execCommand('copy');
    document.body.removeChild(tempInput);
    alert('Copied to clipboard.');
}

function renderPyqs() {
    const list = document.getElementById('pyqsList');
    if (!list) return;

    if (!allData.pyqs.length) {
        list.innerHTML = '<div class="resource-empty">No PYQs added yet.</div>';
        updateDashboardStats();
        return;
    }

    list.innerHTML = allData.pyqs.map((pyq, index) => {
        const primaryFile = normalizeStoredLink(pyq.file || pyq.server1);
        const secondaryFile = normalizeStoredLink(pyq.file2 || pyq.server2);

        return `
        <article class="resource-card">
            <div class="resource-top">
                <div>
                    <div class="resource-kicker">${escapeHtml(DSMNRUDocumentTypes.label(pyq.type))}</div>
                    <h5 class="resource-title">${escapeHtml(pyq.title)}</h5>
                    <div class="resource-meta">
                        ${pyq.course ? `<span class="resource-pill">${escapeHtml(pyq.course)}</span>` : ''}
                        ${pyq.semester ? `<span class="resource-pill">${escapeHtml(pyq.semester)} sem</span>` : ''}
                        ${pyq.session ? `<span class="resource-pill">${escapeHtml(pyq.session)} session</span>` : ''}
                    </div>
                </div>
                <div class="resource-actions">
                    ${primaryFile ? `<button class="btn btn-sm btn-outline-light" onclick='copyToClipboard(${JSON.stringify(primaryFile)})'>Copy Server 1</button>` : ''}
                    ${secondaryFile ? `<button class="btn btn-sm btn-outline-light" onclick='copyToClipboard(${JSON.stringify(secondaryFile)})'>Copy Server 2</button>` : ''}
                    <button class="btn btn-sm btn-outline-primary" onclick="editPyqById('${pyq.id}')">Edit</button>
                    <button class="btn btn-sm btn-outline-danger" onclick="deletePyqById('${pyq.id}')">Delete</button>
                </div>
            </div>
            <div class="resource-detail">
                <div>Server 1: ${escapeHtml(primaryFile)}</div>
                <div>Server 2: ${escapeHtml(secondaryFile || 'null')}</div>
            </div>
        </article>
    `;
    }).join('');

    updateDashboardStats();
}

function renderUsers() {
    const list = document.getElementById('usersList');
    if (!list) return;

    if (!allData.users.length) {
        list.innerHTML = '<div class="resource-empty">No registered users found.</div>';
        updateDashboardStats();
        return;
    }

    list.innerHTML = allData.users.map((user, index) => {
        const createdAt = user.createdAt ? new Date(user.createdAt.toDate()).toLocaleString() : 'Unknown';
        return `
        <article class="resource-card">
            <div class="resource-top">
                <div class="d-flex align-items-start gap-3">
                    <div class="contributor-avatar-small">${escapeHtml((user.name || user.signupName || 'U').slice(0, 2).toUpperCase())}</div>
                    <div>
                        <h5 class="resource-title">${escapeHtml(user.name || user.signupName || 'Unnamed User')}</h5>
                        <div class="resource-meta">
                            <span class="resource-pill">${escapeHtml(user.role || 'user')}</span>
                            <span class="resource-pill">${escapeHtml(user.course || user.signupCourse || 'N/A')}</span>
                        </div>
                    </div>
                </div>
                <div class="resource-actions">
                    <button class="btn btn-sm btn-outline-primary" onclick="editUser('${user.uid}')"><i class="fas fa-edit me-1"></i>Edit</button>
                    <button class="btn btn-sm btn-outline-danger" onclick="deleteUser('${user.uid}', '${(user.name || user.signupName || 'user').replace(/'/g, "\\'")}')"><i class="fas fa-trash me-1"></i>Delete</button>
                </div>
            </div>
            <div class="resource-detail">
                <div>Email: ${escapeHtml(user.email || user.signupEmail || 'No email')}</div>
                <div>Phone: ${escapeHtml(user.phone || 'N/A')}</div>
                <div>Created: ${escapeHtml(createdAt)}</div>
            </div>
        </article>
    `;
    }).join('');

    updateDashboardStats();
}

function addItem(type, item) {
    if (type === 'pyqs') item = { ...item, type: DSMNRUDocumentTypes.validate(item.type) };
    // New PYQs receive a persistent title-based slug base in the same write.
    // The Worker adds a document-ID suffix only if a collision exists.
    const payload = (type === 'pyqs' && item && item.title && !isPersistentPyqSlug(item.slug))
        ? { ...item, slug: createPersistentPyqSlug(item.title) }
        : item;

    db.collection(type).add(payload)
        .then(docRef => {
            if (type === 'pyqs' || type === 'contributors') invalidateApiCache();
            allData[type].push({ id: docRef.id, ...payload });
            renderLists();
            alert('Item added successfully!');
        })
        .catch(error => {
            console.error('Error adding item:', error);
            alert('Error adding item. Please try again.');
        });
}

function editItem(type, index, item) {
    const existing = allData[type][index];
    if (!existing || !existing.id) {
        alert('Unable to find item id to update.');
        return;
    }

    if (type === 'pyqs') item = { ...item, type: DSMNRUDocumentTypes.validate(item.type === undefined ? existing.type : item.type) };

    // First title edit for an older document captures its current base. Later
    // title edits preserve that base, so already-published /pyq URLs do not
    // change. This remains one normal admin write, never a crawler-side write.
    const payload = (type === 'pyqs' && !isPersistentPyqSlug(existing.slug))
        ? { ...item, slug: createPersistentPyqSlug(existing.title || item.title) }
        : item;

    db.collection(type).doc(existing.id).set(payload, { merge: true })
        .then(() => {
            if (type === 'pyqs' || type === 'contributors') invalidateApiCache();
            allData[type][index] = { ...existing, ...payload };
            renderLists();
            alert('Item updated successfully!');
        })
        .catch(error => {
            console.error('Error updating item:', error);
            alert('Error updating item. Please try again.');
        });
}

function deleteItem(type, index) {
    // support both index and id (for backward compat)
    let idx = index;
    if (typeof index === 'string' && isNaN(parseInt(index))) {
        idx = allData[type].findIndex(p => p.id === index);
        if (idx === -1) { alert('Item not found'); return; }
    }
    if (confirm('Are you sure you want to delete this item?')) {
        const existing = allData[type][idx];
        if (!existing || !existing.id) {
            alert('Unable to find item id to delete.');
            return;
        }
        db.collection(type).doc(existing.id).delete()
            .then(() => {
                if (type === 'pyqs') {
                    syncPaperHashIndex('remove', {
                        hash: existing.sha256 || existing.fileSha256 || '',
                        id: existing.id || '',
                        slug: existing.slug || ''
                    });
                }
                if (type === 'pyqs' || type === 'contributors') invalidateApiCache();
                allData[type].splice(idx, 1);
                renderLists();
                alert('Item deleted successfully!');
            })
            .catch(error => {
                console.error('Error deleting item:', error);
                const msg = error && error.code === 'permission-denied' ? 'permission denied — check admin login & Firestore rules (isAdminByEmail must match your email)' : (error.message || 'Please try again.');
                alert('Error deleting item: ' + msg);
            });
    }
}

function saveData() {
    // Deprecated for Firestore-based flows. Keep for compatibility but warn.
    console.warn('saveData() called - this project now uses Firestore. Use addItem/editItem/deleteItem instead.');
}

function buildPyqTitle(course,branch, semester, subject, session) {
    let title = `${normalizePyqText(course)}`;
    if (branch) {
        title += ` ${normalizePyqText(branch)}`;
    }
    title += ` ${normalizePyqText(semester)} Sem ${normalizePyqText(subject)} {${normalizePyqText(session)}}`;
    return title;
}

function normalizePyqText(value) {
    return (value || '').toString().replace(/\s+/g, ' ').trim();
}

// Keep this title-only base in sync with worker/src/slug.js. It is stored only
// by admin create/edit flows; the Worker remains responsible for collision
// suffixes because it sees the complete public search index.
function createPersistentPyqSlug(title) {
    const base = String(title || '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim()
        .replace(/&/g, ' and ')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 180);
    // Keep a safe base even for a title made wholly of non-Latin characters.
    // The Worker will apply its deterministic document-ID collision suffix.
    return base || 'pyq';
}

function isPersistentPyqSlug(value) {
    const candidate = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return !!candidate && candidate === createPersistentPyqSlug(candidate);
}

function buildPyqDescription(title) {
    const normalizedTitle = normalizePyqText(title) || 'Document';
    return `${normalizedTitle} for DSMNRU`;
}

function pyqTitleExists(title) {
    return db.collection('pyqs').where('title', '==', title).get()
        .then(snapshot => !snapshot.empty)
        .catch(error => {
            console.error('Error checking for duplicate PYQ title:', error);
            alert('Unable to validate duplicate PYQ titles right now. Please try again.');
            return null;
        });
}

// Global functions for onclick — id-based (fixes filtered-list delete bug)
window.editPyqById = function(id) {
    const pyq = allData.pyqs.find(p => p.id === id);
    if (!pyq) { alert('PYQ not found (maybe already deleted). Refresh.'); return; }
    document.getElementById('editType').value = 'pyqs';
    document.getElementById('editIndex').value = id;
    document.getElementById('editIndex').dataset.reference = 'id';
    document.getElementById('editTitle').value = pyq.title;
    document.getElementById('editFile').value = normalizeStoredLink(pyq.file || pyq.server1);
    document.getElementById('editFile2').value = normalizeStoredLink(pyq.file2 || pyq.server2);
    document.getElementById('editDocumentType').value = DSMNRUDocumentTypes.read(pyq.type);
    document.getElementById('editDescription').value = pyq.description || '';
    for (const field of ['Course', 'Semester', 'Subject', 'Session', 'Branch']) {
        document.getElementById('edit' + field).value = pyq[field.toLowerCase()] || '';
    }
    updateDocumentTypeFields('edit');
    new bootstrap.Modal(document.getElementById('editModal')).show();
};
window.deletePyqById = function(id) {
    const idx = allData.pyqs.findIndex(p => p.id === id);
    if (idx === -1) { alert('PYQ not found. Refresh the list.'); return; }
    const pyq = allData.pyqs[idx];
    if (!confirm(`Delete "${pyq.title}"? This cannot be undone.`)) return;
    const deleteBtn = window.event && window.event.target ? window.event.target : null;
    if (deleteBtn) deleteBtn.disabled = true;
    db.collection('pyqs').doc(id).delete()
        .then(() => {
            invalidateApiCache();
            allData.pyqs.splice(idx, 1);
            renderPyqs();
            updateDashboardStats();
            alert('Item deleted successfully!');
        })
        .catch(error => {
            console.error('Error deleting PYQ:', error);
            const msg = error && error.message ? error.message : 'Please try again.';
            if (error && error.code === 'permission-denied') {
                alert('Delete failed: permission denied. Check Firestore rules & that you are logged in as admin ('+ (error.message||'') +').');
            } else {
                alert('Error deleting item: ' + msg);
            }
            if (deleteBtn) deleteBtn.disabled = false;
        });
};
// keep old index-based for backward compat (now delegates to id)
window.editPyq = function(index) {
    // if index is actually an id string (from old cached HTML), delegate
    if (typeof index === 'string' && isNaN(index)) { return window.editPyqById(index); }
    const pyq = allData.pyqs[index];
    if (!pyq) { alert('PYQ not found'); return; }
    return window.editPyqById(pyq.id);
};

window.deleteItem = deleteItem;
window.editUser = function(uid) {
    const user = allData.users.find(item => item.uid === uid);
    if (!user) {
        alert('User not found.');
        return;
    }

    document.getElementById('userEditUid').value = user.uid || '';
    document.getElementById('userEditName').value = user.name || user.signupName || '';
    document.getElementById('userEditEmail').value = user.email || user.signupEmail || '';
    document.getElementById('userEditCourse').value = user.course || user.signupCourse || '';
    document.getElementById('userEditPhone').value = user.phone || '';
    document.getElementById('userEditRole').value = user.role || 'user';
    document.getElementById('userEditCreatedAt').value = user.createdAt ? new Date(user.createdAt.toDate()).toLocaleString() : 'Unknown';

    const modal = new bootstrap.Modal(document.getElementById('userEditModal'));
    modal.show();
};

window.deleteUser = function(uid, name) {
    if (confirm(`Are you sure you want to delete ${name}?`)) {
        db.collection('users').doc(uid).delete()
            .then(() => {
                allData.users = allData.users.filter(item => item.uid !== uid);
                renderUsers();
                alert('User record deleted successfully!');
            })
            .catch(error => {
                console.error('Error deleting user:', error);
                alert('Error deleting user: ' + error.message);
            });
    }
};

    document.addEventListener('DOMContentLoaded', function() {
        const userEditForm = document.getElementById('userEditForm');
        if (!userEditForm) return;

        userEditForm.addEventListener('submit', function(e) {
            e.preventDefault();

            const uid = document.getElementById('userEditUid').value;
            const name = document.getElementById('userEditName').value.trim();
            const email = document.getElementById('userEditEmail').value.trim();
            const course = document.getElementById('userEditCourse').value.trim();
            const phone = document.getElementById('userEditPhone').value.trim();
            const role = document.getElementById('userEditRole').value.trim();

            if (!uid || !name || !email || !course || !phone || !role) {
                alert('All user fields are required.');
                return;
            }

            const updatedUser = {
                uid,
                name,
                email,
                course,
                phone,
                role,
                signupName: name,
                signupEmail: email,
                signupCourse: course
            };

            db.collection('users').doc(uid).set(updatedUser, { merge: true })
                .then(() => {
                    const index = allData.users.findIndex(item => item.uid === uid);
                    if (index !== -1) {
                        allData.users[index] = { ...allData.users[index], ...updatedUser };
                    }
                    renderUsers();
                    bootstrap.Modal.getInstance(document.getElementById('userEditModal')).hide();
                    alert('User updated successfully!');
                })
                .catch(error => {
                    console.error('Error updating user:', error);
                    alert('Error updating user: ' + error.message);
                });
        });
    });
// Pending Uploads Management — PYQ submissions + contribution points
// ─────────────────────────────────────────────────────────────────────
// The review queue holds every submission (pending / approved / rejected).
//   Approve → status approved + reviewedAt/reviewedBy + exactly +10 points to
//             the uploader's normalized email + a ledger entry (idempotent).
//   Reject  → status rejected + reviewedAt/reviewedBy + no points, ever.
// Approval NEVER publishes a PYQ — permanent publishing stays the manual
// "Quick create" flow below, exactly as before.

let submissionFilter = 'pending';
const submissionActionBusy = new Set();

function submissionStatusOf(doc) {
    if (window.DSMNRUPoints) return window.DSMNRUPoints.submissionStatus(doc && doc.status);
    const raw = String((doc && doc.status) || 'pending').trim().toLowerCase();
    return (raw === 'approved' || raw === 'rejected') ? raw : 'pending';
}

function submissionEmailOf(doc) {
    if (window.DSMNRUPoints) return window.DSMNRUPoints.submissionEmail(doc);
    return String((doc && (doc.studentEmail || doc.email)) || '').trim().toLowerCase();
}

function rewardPointsValue() {
    return window.DSMNRUPoints ? window.DSMNRUPoints.PYQ_UPLOAD_REWARD_POINTS : 10;
}

function getSubmissionCounts() {
    const counts = { pending: 0, approved: 0, rejected: 0 };
    allData.pendingUploads.forEach(doc => {
        const status = submissionStatusOf(doc);
        if (counts[status] !== undefined) counts[status] += 1;
    });
    return counts;
}

function uploadTimestampValue(doc) {
    const value = doc && doc.uploadedAt;
    if (!value) return 0;
    if (typeof value.toDate === 'function') {
        const date = value.toDate();
        return Number.isFinite(date.getTime()) ? date.getTime() : 0;
    }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

function reviewTimestampValue(doc) {
    const value = doc && doc.reviewedAt;
    if (!value) return 0;
    if (typeof value.toDate === 'function') {
        const date = value.toDate();
        return Number.isFinite(date.getTime()) ? date.getTime() : 0;
    }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

function loadPendingUploads() {
    // Every submission (all statuses), newest first. Bounded read so the
    // review queue stays cheap as approved/rejected history grows.
    return db.collection('pendingUploads').limit(300).get()
        .then(snapshot => {
            allData.pendingUploads = snapshot.docs
                .map(doc => ({ id: doc.id, ...doc.data() }))
                .sort((a, b) => uploadTimestampValue(b) - uploadTimestampValue(a));
            renderPendingUploads(allData.pendingUploads);
        })
        .catch(error => {
            console.error('Error loading pending uploads:', error);
        });
}

function filterSubmissions(filter) {
    submissionFilter = filter || 'pending';
    document.querySelectorAll('.submission-filter-btn').forEach(btn => {
        const isActive = btn.getAttribute('data-filter') === submissionFilter;
        btn.classList.toggle('active', isActive);
        btn.classList.toggle('btn-primary', isActive);
        btn.classList.toggle('btn-outline-success', !isActive && btn.getAttribute('data-filter') === 'approved');
        btn.classList.toggle('btn-outline-danger', !isActive && btn.getAttribute('data-filter') === 'rejected');
        btn.classList.toggle('btn-outline-light', !isActive && (btn.getAttribute('data-filter') === 'all' || btn.getAttribute('data-filter') === 'pending'));
    });
    renderPendingUploads(allData.pendingUploads);
}

function submissionStatusBadge(status) {
    if (status === 'approved') {
        return '<span class="resource-pill submission-status submission-status-approved"><i class="fas fa-circle-check me-1"></i> Approved</span>';
    }
    if (status === 'rejected') {
        return '<span class="resource-pill submission-status submission-status-rejected"><i class="fas fa-circle-xmark me-1"></i> Rejected</span>';
    }
    return '<span class="resource-pill submission-status submission-status-pending"><i class="fas fa-hourglass-half me-1"></i> Pending</span>';
}

function setSubmissionCardBusy(docId, busy) {
    const card = document.querySelector('[data-submission-id="' + docId + '"]');
    if (!card) return;
    card.querySelectorAll('button').forEach(btn => { btn.disabled = !!busy; });
}

function renderPendingUploads(submissions) {
    const list = document.getElementById('pendingUploadsList');
    const noPendingMessage = document.getElementById('noPendingMessage');
    if (!list) return;

    const all = Array.isArray(submissions) ? submissions : allData.pendingUploads;
    const visible = all.filter(doc => submissionFilter === 'all' || submissionStatusOf(doc) === submissionFilter);

    updateDashboardStats();

    if (!visible.length) {
        list.innerHTML = '';
        if (noPendingMessage) {
            noPendingMessage.style.display = 'block';
            noPendingMessage.textContent = submissionFilter === 'pending'
                ? 'No pending uploads at the moment.'
                : 'No ' + submissionFilter + ' submissions yet.';
        }
        return;
    }

    if (noPendingMessage) noPendingMessage.style.display = 'none';

    list.innerHTML = visible.map((doc, index) => {
        const data = doc;
        const status = submissionStatusOf(data);
        const isPending = status === 'pending';
        const uploadedAt = uploadTimestampValue(data);
        const uploadDate = uploadedAt ? new Date(uploadedAt).toLocaleString() : 'Unknown';
        const reviewedAt = reviewTimestampValue(data);
        const email = submissionEmailOf(data);
        const reward = rewardPointsValue();

        let pointsLine = '';
        if (status === 'approved') {
            const awarded = data.pointsAwarded === true ? '+' + reward : '0';
            pointsLine = '<div>Points: <strong>' + awarded + '</strong>'
                + (email ? ' → <code>' + escapeHtml(email) + '</code>' : '')
                + (data.pointsTransactionId ? ' <span class="text-muted">(txn ' + escapeHtml(data.pointsTransactionId) + ')</span>' : '')
                + '</div>';
        } else if (status === 'pending') {
            pointsLine = '<div class="text-muted">Points: +' + reward + ' on approval</div>';
        } else {
            pointsLine = '<div class="text-muted">Points: 0 (rejected)</div>';
        }

        const reasonLine = status === 'rejected' && data.rejectionReason
            ? '<div>Reason: ' + escapeHtml(data.rejectionReason) + '</div>'
            : '';
        const reviewedLine = data.reviewedBy
            ? '<div class="text-muted">Reviewed by ' + escapeHtml(data.reviewedBy) + (reviewedAt ? ' • ' + new Date(reviewedAt).toLocaleString() : '') + '</div>'
            : '';

        const reviewButtons = isPending
            ? `<button class="btn btn-sm btn-success" onclick="approveSubmission('${doc.id}')">
                    <i class="fas fa-check me-1"></i> Approve <span class="btn-points">+${reward}</span>
                </button>
                <button class="btn btn-sm btn-outline-danger" onclick="rejectSubmission('${doc.id}')">
                    <i class="fas fa-ban me-1"></i> Reject <span class="btn-points">0</span>
                </button>`
            : '';

        return `
            <article class="resource-card" data-submission-id="${doc.id}" data-status="${status}">
                <div class="resource-top">
                    <div>
                        <div class="resource-kicker">${escapeHtml(status)} submission ${index + 1}</div>
                        <h5 class="resource-title">${escapeHtml(data.title)}</h5>
                        <div class="resource-meta">
                            ${submissionStatusBadge(status)}
                            <span class="resource-pill">${escapeHtml(data.course || 'N/A')}</span>
                            <span class="resource-pill">${escapeHtml(data.semester || 'N/A')}</span>
                        </div>
                    </div>
                    <div class="resource-actions">
                        ${reviewButtons}
                        <button class="btn btn-sm btn-outline-info" onclick="previewPendingFile('${data.downloadUrl}')">
                            <i class="fas fa-eye me-1"></i> Preview
                        </button>
                        <button class="btn btn-sm btn-outline-info" onclick="downloadPendingFile('${data.downloadUrl}', '${String(data.fileName || '').replace(/'/g, "\\'")}')">
                            <i class="fas fa-download me-1"></i> Download
                        </button>
                        <button class="btn btn-sm btn-outline-light" onclick='copyToClipboard(${JSON.stringify(data.downloadUrl || '')})'>Copy URL</button>
                        <button class="btn btn-sm btn-outline-danger" onclick="deletePendingUpload('${doc.id}')">
                            <i class="fas fa-trash me-1"></i> Delete
                        </button>
                    </div>
                </div>
                <div class="resource-detail">
                    <div>File: <code>${escapeHtml(data.fileName || 'unnamed-file')}</code></div>
                    <div>Uploaded by: <strong>${escapeHtml(data.studentName || 'Anonymous')}</strong>${email ? ' • <code>' + escapeHtml(email) + '</code>' : ''}</div>
                    <div>${escapeHtml(uploadDate)}</div>
                    ${pointsLine}
                    ${reasonLine}
                    ${reviewedLine}
                </div>
                ${isPending ? duplicateHintPlaceholder(data) : ''}
            </article>
        `;
    }).join('');

    // Fill the duplicate hints once the PYQ index is available (async, and
    // purely additive — it never touches a submission's status or points).
    renderDuplicateHints(visible);
}

// ── Duplicate-detection assistance ────────────────────────────────────
// ADMIN ASSISTANCE ONLY. This never changes a submission's status, never
// awards or withholds points, and never hides a submission: it lists the most
// relevant existing PYQs (title-led, course/semester only adjust confidence)
// so the admin can open the paper and decide — same paper → Reject (0 points),
// different paper → Approve (+10 points).
// Matching itself lives in duplicate-check.js (shared, unit-tested).

let duplicateIndex = null;
let duplicateIndexPromise = null;
let duplicateIndexSource = null;   // 'firestore' (authoritative) | 'api-cache' (may lag)

/**
 * Pull the PYQ title/course/semester list from the Worker API first: it is
 * edge/KV cached and costs zero Firestore reads. Falls back to a direct read
 * (the admin already has `pyqs` read permission) if the API is unreachable.
 */
async function fetchPyqsFromWorkerApi() {
    const items = [];
    let page = 1;
    let totalPages = 1;
    do {
        const response = await fetch(`${API_BASE_URL}/pyqs?limit=100&page=${page}`, {
            headers: { Accept: 'application/json' }
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const data = await response.json();
        (data.items || []).forEach(item => items.push({
            id: item.id,
            title: item.title || '',
            course: item.course || '',
            semester: item.semester || ''
        }));
        totalPages = Number(data.totalPages) || 1;
        page += 1;
    } while (page <= totalPages && page <= 20); // hard stop: 2000 papers
    return items;
}

function duplicateFieldsFrom(doc) {
    return {
        id: doc.id,
        title: doc.title || '',
        course: doc.course || '',
        semester: doc.semester || ''
    };
}

/**
 * Duplicate matching MUST see every published PYQ, so it reads the source of
 * truth. The Worker's /api/pyqs list is served from a KV search index that is
 * refreshed after Firebase-token admin invalidation, but it can intentionally
 * serve its prior snapshot during the short stale-while-revalidate window.
 * The API is therefore only a last-resort fallback, and when it is used the
 * admin is told the list may be incomplete.
 */
function fetchDuplicateIndex() {
    // Reuse the library already in memory (opening "All PYQs" loads it).
    if (pyqsLoaded && Array.isArray(allData.pyqs) && allData.pyqs.length) {
        duplicateIndexSource = 'firestore';
        return Promise.resolve(allData.pyqs.map(duplicateFieldsFrom));
    }
    return db.collection('pyqs').get()
        .then(snapshot => {
            duplicateIndexSource = 'firestore';
            return snapshot.docs.map(doc => duplicateFieldsFrom({ id: doc.id, ...(doc.data() || {}) }));
        })
        .catch(error => {
            console.warn('Duplicate check: direct pyqs read failed (' + error.message + ') — falling back to the cached Worker API.');
            return fetchPyqsFromWorkerApi().then(items => {
                duplicateIndexSource = 'api-cache';
                return items;
            });
        });
}

/** Drop the cached index (called on every PYQ add/edit/delete/import). */
function invalidateDuplicateIndex() {
    duplicateIndex = null;
    duplicateIndexPromise = null;
    duplicateIndexSource = null;
}

function loadDuplicateIndex() {
    if (duplicateIndex) return Promise.resolve(duplicateIndex);
    if (!duplicateIndexPromise) {
        duplicateIndexPromise = fetchDuplicateIndex()
            .then(items => { duplicateIndex = items; return items; })
            .catch(error => { duplicateIndexPromise = null; throw error; });
    }
    return duplicateIndexPromise;
}

function duplicateSignalBadge(kind, value) {
    if (kind === 'match') return '<span class="dup-signal dup-signal-ok"><i class="fas fa-check me-1"></i>' + escapeHtml(value) + '</span>';
    if (kind === 'different') return '<span class="dup-signal dup-signal-diff"><i class="fas fa-xmark me-1"></i>' + escapeHtml(value) + '</span>';
    return '<span class="dup-signal dup-signal-unknown"><i class="fas fa-question me-1"></i>' + escapeHtml(value) + ' not compared</span>';
}

function duplicateHintPlaceholder(submission) {
    const helpers = window.DSMNRUDuplicates;
    if (!helpers || !helpers.hasText(submission.title)) return '';
    return `<div class="duplicate-hints" id="duplicateHints-${submission.id}">
                    <span class="dup-loading"><i class="fas fa-magnifying-glass me-1"></i> Checking for similar PYQs…</span>
                </div>`;
}

function setDuplicateHint(submissionId, html) {
    const el = document.getElementById('duplicateHints-' + submissionId);
    if (el) el.innerHTML = html;
}

/** Fill the per-submission hint blocks. Purely additive — no status writes. */
async function renderDuplicateHints(submissions) {
    const helpers = window.DSMNRUDuplicates;
    if (!helpers) return;
    // Duplicate matching is only useful (and only worth its read) inside the
    // Review Queue workspace — the dashboard reuses the same renderer for its
    // "needs attention" summary and must stay read-light.
    const reviewView = document.getElementById('view-review');
    if (!reviewView || !reviewView.classList.contains('active')) return;
    const targets = (submissions || []).filter(item => submissionStatusOf(item) === 'pending' && helpers.hasText(item.title));
    if (!targets.length) return;

    let index;
    try {
        index = await loadDuplicateIndex();
    } catch (error) {
        console.warn('Duplicate check unavailable:', error.message);
        targets.forEach(item => setDuplicateHint(item.id, '<span class="dup-none">Could not load the PYQ list to compare against.</span>'));
        return;
    }

    targets.forEach(submission => {
        const candidates = helpers.findCandidates(submission, index, { limit: 5 });
        if (!candidates.length) {
            setDuplicateHint(submission.id, '<span class="dup-none">No similar PYQs found — you can approve without a duplicate check.</span>');
            return;
        }

        const rows = candidates.map(candidate => {
            const pyq = candidate.pyq;
            const percent = Math.round(candidate.confidence * 100);
            const band = candidate.confidence >= 0.75 ? 'dup-confidence-high'
                : candidate.confidence >= 0.55 ? 'dup-confidence-mid' : 'dup-confidence-low';
            const courseBadge = duplicateSignalBadge(candidate.course, 'course');
            const semesterBadge = duplicateSignalBadge(candidate.semester, 'semester');
            return `<div class="dup-item">
                        <div class="dup-item-head">
                            <span class="dup-confidence ${band}">${percent}%</span>
                            <a href="paper.html?id=${encodeURIComponent(pyq.id)}" target="_blank" rel="noopener">${escapeHtml(pyq.title || 'Untitled')}</a>
                            <a class="dup-view" href="paper.html?id=${encodeURIComponent(pyq.id)}" target="_blank" rel="noopener">View</a>
                        </div>
                        <div class="dup-item-meta">
                            <span class="dup-label">${escapeHtml(helpers.confidenceLabel(candidate.confidence))}</span>
                            ${courseBadge}
                            ${semesterBadge}
                        </div>
                    </div>`;
        }).join('');

        const staleNote = duplicateIndexSource === 'api-cache'
            ? '<div class="dup-stale"><i class="fas fa-clock-rotate-left me-1"></i> Matched against the cached Worker index — it can lag behind Firestore. Refresh to re-check.</div>'
            : '';
        setDuplicateHint(submission.id, `${staleNote}<div class="dup-head">
                        <i class="fas fa-triangle-exclamation me-1"></i> Possible Existing PYQs (${candidates.length})
                        <span class="dup-note">warning only — never auto-rejected, you decide</span>
                    </div>
                    ${rows}
                    <div class="dup-foot">Open a paper to compare → same paper: <strong>Reject</strong> (0 points) · different paper: <strong>Approve</strong> (+${rewardPointsValue()} points)</div>`);
    });
}

/** Open the temporary gofile page in a new tab so the admin can read the paper. */
function previewPendingFile(downloadUrl) {
    if (!downloadUrl) { alert('This submission has no file link.'); return; }
    window.open(downloadUrl, '_blank', 'noopener');
}

function downloadPendingFile(downloadUrl, fileName) {
    const a = document.createElement('a');
    a.href = downloadUrl;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
}

function deletePendingUpload(docId) {
    if (confirm('Delete this pending upload from the list? The file on gofile.io will auto-delete after 30 days.')) {
        const existing = (allData.pendingUploads || []).find(item => item.id === docId) || null;
        // Delete from Firestore only
        db.collection('pendingUploads').doc(docId).delete()
            .then(() => {
                const pendingHash = existing && (existing.sha256 || existing.fileSha256);
                if (pendingHash) {
                    syncPaperHashIndex('remove', { hash: pendingHash, id: docId });
                }
                alert('Upload removed from pending list!');
                loadPendingUploads();
            })
            .catch(error => {
                console.error('Error deleting upload:', error);
                alert('Error deleting upload: ' + error.message);
            });
    }
}

/**
 * Best-effort sync of a paper's raw pre-watermark SHA-256 hash with the
 * Worker's consolidated `pyqs:hashes` KV index (`POST` on approve, `DELETE` on
 * reject or delete). Never throws so admin Firestore workflows stay resilient.
 */
async function syncPaperHashIndex(action, payload) {
    try {
        if (!auth || !auth.currentUser || typeof auth.currentUser.getIdToken !== 'function' || typeof fetch !== 'function') {
            return { ok: false, skipped: true };
        }
        const data = payload || {};
        const cleanHash = String(data.hash || data.sha256 || data.fileSha256 || '').trim().toLowerCase();
        const isValidHash = /^[a-f0-9]{64}$/.test(cleanHash);
        const cleanId = String(data.id || '').trim();
        const cleanSlug = String(data.slug || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '');

        if (action === 'register') {
            if (!isValidHash) return { ok: false, skipped: true };
            const idToken = await auth.currentUser.getIdToken();
            const resp = await fetch(API_BASE_URL + '/admin/hashes', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': 'Bearer ' + idToken
                },
                body: JSON.stringify({
                    hash: cleanHash,
                    title: String(data.title || '').slice(0, 200),
                    slug: cleanSlug,
                    id: cleanId,
                    status: data.status || 'approved'
                })
            });
            return { ok: resp.ok, status: resp.status };
        }

        if (action === 'remove') {
            if (!isValidHash && !cleanId && !cleanSlug) return { ok: false, skipped: true };
            const idToken = await auth.currentUser.getIdToken();
            const resp = await fetch(API_BASE_URL + '/admin/hashes', {
                method: 'DELETE',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': 'Bearer ' + idToken
                },
                body: JSON.stringify({
                    ...(isValidHash ? { hash: cleanHash } : {}),
                    ...(cleanId ? { id: cleanId } : {}),
                    ...(cleanSlug ? { slug: cleanSlug } : {})
                })
            });
            return { ok: resp.ok, status: resp.status };
        }
    } catch (err) {
        console.warn('Paper hash KV sync skipped:', err && err.message);
    }
    return { ok: false };
}

// ── Approve / Reject (the only path that can award points) ──────────

function requireAdminForReview() {
    if (!currentAdmin) {
        alert('Admin sign-in required to review submissions.');
        return false;
    }
    return true;
}

/**
 * Find the Firebase account that already owns this email (if any) so an
 * existing user's profile shows the points immediately. Non-fatal: points
 * always live on the email-based reward account.
 */
async function resolveRewardUid(email) {
    try {
        const byEmail = await db.collection('users').where('email', '==', email).limit(1).get();
        if (!byEmail.empty) {
            const data = byEmail.docs[0].data() || {};
            return data.uid || byEmail.docs[0].id;
        }
        const bySignupEmail = await db.collection('users').where('signupEmail', '==', email).limit(1).get();
        if (!bySignupEmail.empty) {
            const data = bySignupEmail.docs[0].data() || {};
            return data.uid || bySignupEmail.docs[0].id;
        }
    } catch (error) {
        console.warn('Could not resolve a user for ' + email + ':', error.message);
    }
    return null;
}

/**
 * Best-effort review-outcome email via the Cloudflare Worker (Resend).
 *
 * Called ONLY after the review action already succeeded in Firestore:
 *   - 'approved'  → after the reward transaction returned awarded: true, so
 *                   the existing idempotency guard guarantees the student is
 *                   emailed at most once per submission even on retries.
 *   - 'rejected'  → after the rejection update succeeded.
 *
 * Fire-and-forget with its own timeout: email is secondary to the review, so
 * this never blocks the admin UI, never throws, and a failure never turns an
 * already-successful approval/rejection into an error. All content is
 * re-validated and HTML-escaped server-side; the Worker only accepts this
 * call with a verified Firebase admin token.
 */
function notifyReviewStatusEmail(kind, submission, extra) {
    try {
        if (!auth || !auth.currentUser || (kind !== 'approved' && kind !== 'rejected')) return;
        const email = submissionEmailOf(submission);
        if (!email) return;

        auth.currentUser.getIdToken(true).then(function (idToken) {
            const payload = {
                to: email,
                studentName: String((submission && (submission.studentName || submission.name)) || ''),
                title: String((submission && submission.title) || ''),
                course: String((submission && submission.course) || ''),
                semester: String((submission && submission.semester) || ''),
                submissionId: String((submission && submission.id) || '')
            };
            if (kind === 'approved' && extra && extra.pointsBalance !== undefined && extra.pointsBalance !== null) {
                payload.pointsBalance = extra.pointsBalance;
            }
            if (kind === 'rejected' && extra && extra.reason) {
                payload.reason = String(extra.reason);
            }
            return fetch(API_BASE_URL + '/email/' + kind, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': 'Bearer ' + idToken
                },
                body: JSON.stringify(payload)
            });
        }).then(function (response) {
            if (response && !response.ok) {
                console.warn('Submission ' + kind + ' email was not sent (HTTP ' + response.status + '). The review action itself is unaffected.');
            }
        }).catch(function (error) {
            console.warn('Submission ' + kind + ' email skipped: ' + ((error && error.message) ? error.message : error));
        });
    } catch (error) {
        console.warn('Submission ' + kind + ' email skipped: ' + ((error && error.message) ? error.message : error));
    }
}

function showAdminToast(message, variant) {
    const type = variant || 'success';
    const text = String(message || '').trim();
    if (!text) return;
    try {
        let container = document.getElementById('adminToastContainer');
        if (!container && document.body) {
            container = document.createElement('div');
            container.id = 'adminToastContainer';
            container.className = 'admin-toast-container';
            container.setAttribute('role', 'status');
            container.setAttribute('aria-live', 'polite');
            container.setAttribute('aria-atomic', 'true');
            document.body.appendChild(container);
        }
        if (!container) return;
        const iconMap = {
            success: 'fa-check-circle text-success',
            info: 'fa-info-circle text-info',
            warning: 'fa-exclamation-triangle text-warning',
            danger: 'fa-times-circle text-danger'
        };
        const toast = document.createElement('div');
        toast.className = 'admin-toast toast-' + type;
        toast.setAttribute('data-toast-variant', type);
        const icon = document.createElement('i');
        icon.className = 'fas ' + (iconMap[type] || iconMap.success) + ' mt-1';
        icon.setAttribute('aria-hidden', 'true');
        const body = document.createElement('div');
        body.className = 'admin-toast-message';
        body.textContent = text;
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'admin-toast-close';
        closeBtn.setAttribute('aria-label', 'Dismiss notification');
        closeBtn.textContent = '×';
        closeBtn.addEventListener('click', () => {
            try { toast.remove(); } catch (e) {}
        });
        toast.appendChild(icon);
        toast.appendChild(body);
        toast.appendChild(closeBtn);
        container.appendChild(toast);
        setTimeout(() => {
            try { toast.remove(); } catch (e) {}
        }, 7000);
    } catch (e) {
        // Never break admin actions if DOM toast fails
    }
}

function parseContributorDisplay(rawName, rawCourse) {
    if (window.DSMNRUPoints && typeof window.DSMNRUPoints.parseContributorIdentity === 'function') {
        return window.DSMNRUPoints.parseContributorIdentity(rawName, rawCourse);
    }
    let base = String(rawName || '').replace(/\s+/g, ' ').trim();
    let embedded = '';
    const match = base.match(/^(.*?)\s*\{([^}]*)\}\s*$/);
    if (match && match[1].trim()) {
        base = match[1].trim();
        embedded = match[2].trim();
    }
    if (base && /[^\s@]+@[^\s@]+\.[^\s@]+/.test(base)) {
        base = base.split('@')[0].trim();
    }
    const cleanName = base || 'Student Contributor';
    const rawC = String(rawCourse || embedded || '').replace(/[{}]/g, ' ').replace(/\s+/g, ' ').trim();
    const cleanCourse = (rawC && !/[^\s@]+@[^\s@]+\.[^\s@]+/.test(rawC)) ? rawC.slice(0, 60) : '';
    return {
        name: cleanName,
        course: cleanCourse,
        formattedName: cleanCourse ? (cleanName + ' {' + cleanCourse + '}') : cleanName
    };
}

function extractSubmissionCourseForContributor(submission) {
    if (window.DSMNRUPoints && typeof window.DSMNRUPoints.extractSubmissionCourse === 'function') {
        return window.DSMNRUPoints.extractSubmissionCourse(submission);
    }
    if (!submission || typeof submission !== 'object') return '';
    const direct = String(submission.course || '').replace(/[{}]/g, ' ').replace(/\s+/g, ' ').trim();
    if (direct) return direct.slice(0, 60);
    const fallback = String(submission.studentCourse || '').replace(/[{}]/g, ' ').replace(/\s+/g, ' ').trim();
    if (fallback && fallback.toLowerCase() !== 'general') return fallback.slice(0, 60);
    return '';
}

/**
 * Deduplicate & auto-register a contributor ONLY when a pending submission is
 * approved. Tries the authenticated Cloudflare Worker endpoint first
 * (`POST /api/contributors/auto-register`), falling back to an identical
 * email-deduplicated Firestore write if the Worker endpoint is unreachable.
 *
 * Legacy contributor documents are NEVER overwritten or deleted.
 */
async function registerContributorOnApproval(submission, pointsBalance) {
    const email = submissionEmailOf(submission);
    if (!email) {
        return { ok: false, action: 'error', error: 'missing_email' };
    }

    const course = extractSubmissionCourseForContributor(submission);
    const rawName = String((submission && (submission.studentName || submission.name)) || '').trim();
    const parsed = parseContributorDisplay(rawName || email, course);
    const name = parsed.name.slice(0, 100);
    const cleanCourse = parsed.course;
    const formattedName = parsed.formattedName;
    const avatar = getContributorInitials(name);
    const docType = String((submission && submission.documentType) || '').trim().toLowerCase();
    const role = docType === 'syllabus' ? 'Syllabus Provider' : 'PYQs Provider';
    const accountKey = window.DSMNRUPoints
        ? window.DSMNRUPoints.rewardAccountKey(email)
        : email.replace(/[^a-z0-9]/g, '_');
    const deterministicId = 'contrib_' + accountKey;
    const safePoints = Number.isFinite(Number(pointsBalance)) && Number(pointsBalance) >= 0
        ? Math.floor(Number(pointsBalance))
        : undefined;

    // 1. Primary path: Cloudflare Worker backend endpoint (handles email
    //    deduplication, legacy preservation, safe missing-course fill, and KV bust).
    try {
        if (auth && auth.currentUser && typeof auth.currentUser.getIdToken === 'function' && typeof fetch === 'function') {
            const idToken = await auth.currentUser.getIdToken(true);
            const resp = await fetch(API_BASE_URL + '/contributors/auto-register', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': 'Bearer ' + idToken
                },
                body: JSON.stringify({
                    name: name,
                    email: email,
                    course: cleanCourse,
                    role: role,
                    points: safePoints,
                    submissionId: String((submission && submission.id) || '')
                })
            });
            if (resp && resp.ok) {
                const payload = await resp.json().catch(() => null);
                if (payload && payload.status === 'ok'
                    && (payload.action === 'added' || payload.action === 'skipped' || payload.action === 'updated_course')) {
                    const contrib = payload.contributor || { name, course: cleanCourse, formattedName, avatar, role };
                    if (payload.action === 'added' || payload.action === 'updated_course') {
                        clearLocalContributorsCache();
                        if (contributorsLoaded) loadContributors();
                    }
                    return {
                        ok: true,
                        via: 'worker',
                        action: payload.action,
                        duplicate: Boolean(payload.duplicate),
                        courseFilled: Boolean(payload.courseFilled),
                        contributor: {
                            name: contrib.name || name,
                            course: contrib.course !== undefined ? contrib.course : cleanCourse,
                            formattedName: contrib.formattedName || parseContributorDisplay(contrib.name || name, contrib.course || '').formattedName
                        }
                    };
                }
            }
        }
    } catch (workerErr) {
        console.warn('Worker auto-register unavailable, using Firestore fallback:', (workerErr && workerErr.message) || workerErr);
    }

    // 2. Fallback path: identical email-deduplicated write in Firestore
    //    (preserves all existing/legacy contributors).
    try {
        let existingDoc = null;
        try {
            const byEmail = await db.collection('contributors').where('email', '==', email).limit(1).get();
            if (byEmail && !byEmail.empty && byEmail.docs[0]) {
                existingDoc = { id: byEmail.docs[0].id, ...(byEmail.docs[0].data() || {}) };
            }
        } catch (qErr) {
            console.warn('Contributor email query fallback:', (qErr && qErr.message) || qErr);
        }

        if (!existingDoc) {
            const byIdSnap = await db.collection('contributors').doc(deterministicId).get();
            if (byIdSnap && byIdSnap.exists) {
                existingDoc = { id: byIdSnap.id, ...(byIdSnap.data() || {}) };
            }
        }

        if (!existingDoc) {
            // Check legacy docs that may hold mixed-case email values
            try {
                const allSnap = await db.collection('contributors').get();
                if (allSnap && Array.isArray(allSnap.docs)) {
                    const normalize = window.DSMNRUPoints
                        ? window.DSMNRUPoints.normalizeRewardEmail
                        : (v) => String(v || '').trim().toLowerCase();
                    const found = allSnap.docs.find((d) => {
                        const data = d.data() || {};
                        return data.email && normalize(data.email) === email;
                    });
                    if (found) {
                        existingDoc = { id: found.id, ...(found.data() || {}) };
                    }
                }
            } catch (scanErr) {
                console.warn('Legacy contributor email scan skipped:', (scanErr && scanErr.message) || scanErr);
            }
        }

        const nowIso = new Date().toISOString();

        if (existingDoc) {
            const existingParsed = parseContributorDisplay(existingDoc.name || '', existingDoc.course || '');
            if (!existingParsed.course && cleanCourse) {
                await db.collection('contributors').doc(existingDoc.id).set({
                    course: cleanCourse,
                    updatedAt: nowIso
                }, { merge: true });
                if (contributorsLoaded) loadContributors();
                invalidateApiCache();
                const updatedDisplay = parseContributorDisplay(existingDoc.name || name, cleanCourse);
                return {
                    ok: true,
                    via: 'firestore',
                    action: 'updated_course',
                    duplicate: true,
                    courseFilled: true,
                    contributor: updatedDisplay
                };
            }
            return {
                ok: true,
                via: 'firestore',
                action: 'skipped',
                duplicate: true,
                courseFilled: false,
                contributor: existingParsed
            };
        }

        const record = {
            name: name,
            email: email, // Private backend deduplication key — never returned publicly
            course: cleanCourse,
            avatar: avatar,
            role: role,
            contributions: 1,
            source: 'auto-approval',
            createdAt: nowIso,
            updatedAt: nowIso
        };
        if (safePoints !== undefined) {
            record.points = safePoints;
        }
        if (submission && submission.id) {
            record.lastSubmissionId = String(submission.id);
        }

        await db.collection('contributors').doc(deterministicId).set(record);
        if (contributorsLoaded) loadContributors();
        invalidateApiCache();
        return {
            ok: true,
            via: 'firestore',
            action: 'added',
            duplicate: false,
            courseFilled: false,
            contributor: { name, course: cleanCourse, formattedName }
        };
    } catch (fsErr) {
        console.warn('Could not auto-register contributor:', (fsErr && fsErr.message) || fsErr);
        return { ok: false, action: 'error', error: (fsErr && fsErr.message) || 'unknown' };
    }
}

async function approveSubmission(docId) {
    if (!requireAdminForReview()) return;
    if (submissionActionBusy.has(docId)) return;

    const submission = allData.pendingUploads.find(item => item.id === docId);
    if (!submission) {
        alert('Submission not found — refresh the review queue.');
        return;
    }

    const email = submissionEmailOf(submission);
    if (!email || (window.DSMNRUPoints && !window.DSMNRUPoints.isValidRewardEmail(email))) {
        alert('This submission has no valid email, so points cannot be credited. Delete it instead.');
        return;
    }

    const reward = rewardPointsValue();
    if (!confirm('Approve this PYQ submission?\n\n' + (submission.title || 'Untitled')
        + '\n\n+' + reward + ' points will be credited to ' + email
        + ' and the contributor will be auto-registered (deduplicated by email).'
        + '\nApproval does NOT publish the PYQ — publishing stays manual.')) {
        return;
    }

    submissionActionBusy.add(docId);
    setSubmissionCardBusy(docId, true);

    try {
        const uid = await resolveRewardUid(email);
        const accountKey = window.DSMNRUPoints
            ? window.DSMNRUPoints.rewardAccountKey(email)
            : email.replace(/[^a-z0-9]/g, '_');
        const rewardType = window.DSMNRUPoints ? window.DSMNRUPoints.PYQ_UPLOAD_REWARD_TYPE : 'PYQ_UPLOAD_REWARD';

        // One Firestore transaction: submission status + ledger entry + balance.
        // The ledger document id IS the submission id, so a second approval can
        // never create a second reward.
        const result = await db.runTransaction(async (tx) => {
            const submissionRef = db.collection('pendingUploads').doc(docId);
            const accountRef = db.collection('reward_accounts').doc(accountKey);
            const ledgerRef = db.collection('point_transactions').doc(docId);

            const submissionSnap = await tx.get(submissionRef);
            const accountSnap = await tx.get(accountRef);
            const ledgerSnap = await tx.get(ledgerRef);

            if (!submissionSnap.exists) throw new Error('Submission no longer exists.');

            const reviewedPatch = {
                status: 'approved',
                reviewedAt: firebase.firestore.FieldValue.serverTimestamp(),
                reviewedBy: currentAdmin.email || '',
                reviewedByUid: currentAdmin.uid || '',
                rejectionReason: null
            };

            const alreadyAwarded = ledgerSnap.exists
                || submissionSnap.data().pointsAwarded === true
                || !!submissionSnap.data().pointsTransactionId;

            if (alreadyAwarded) {
                // Status only — never a second reward for the same submission.
                tx.update(submissionRef, reviewedPatch);
                const existing = accountSnap.exists ? (accountSnap.data() || {}) : {};
                return { awarded: false, points: 0, total: Number(existing.points) || 0 };
            }

            const account = accountSnap.exists ? (accountSnap.data() || {}) : {};
            const currentPoints = Number(account.points) || 0;
            const now = firebase.firestore.FieldValue.serverTimestamp();

            tx.set(ledgerRef, {
                email: email,
                amount: reward,
                type: rewardType,
                submissionId: docId,
                rewardAccountKey: accountKey,
                uid: uid || account.uid || null,
                createdBy: currentAdmin.email || '',
                createdAt: now
            });

            tx.set(accountRef, {
                email: email,
                points: currentPoints + reward,
                uid: uid || account.uid || null,
                createdAt: account.createdAt || now,
                updatedAt: now
            }, { merge: true });

            tx.update(submissionRef, Object.assign({}, reviewedPatch, {
                pointsAwarded: true,
                pointsTransactionId: docId,
                pointsAmount: reward,
                pointsEmail: email
            }));

            return { awarded: true, points: reward, total: currentPoints + reward };
        });

        // Approval email only when points were actually awarded NOW: the
        // transaction's idempotency guard means a retried approval returns
        // awarded: false and must not trigger a duplicate reward email.
        if (result.awarded) {
            notifyReviewStatusEmail('approved', submission, { pointsBalance: result.total });
        }

        // Automatically register contributor ONLY on approval (deduplicated by email).
        const contribResult = await registerContributorOnApproval(submission, result.total);

        // Record raw PDF SHA-256 hash in consolidated KV `pyqs:hashes` to block future duplicate uploads.
        const approvedHash = submission.sha256 || submission.fileSha256 || '';
        if (approvedHash) {
            const normTitle = String(submission.title || '').trim().toLowerCase();
            const matchedPyq = (allData.pyqs || []).find(p => p && String(p.title || '').trim().toLowerCase() === normTitle);
            await syncPaperHashIndex('register', {
                hash: approvedHash,
                title: submission.title || '',
                slug: submission.slug || (matchedPyq && matchedPyq.slug) || '',
                id: (matchedPyq && matchedPyq.id) || docId,
                status: 'approved'
            });
        }

        let headline = '';
        let toastVariant = 'success';
        if (contribResult && contribResult.ok && contribResult.action === 'added') {
            headline = 'PYQ Approved & Contributor added (' + contribResult.contributor.formattedName + ')';
            toastVariant = 'success';
        } else if (contribResult && contribResult.ok && contribResult.duplicate) {
            headline = contribResult.courseFilled && contribResult.contributor && contribResult.contributor.course
                ? 'PYQ Approved (Contributor already exists — skipped duplicate; filled course: ' + contribResult.contributor.course + ')'
                : 'PYQ Approved (Contributor already exists — skipped duplicate)';
            toastVariant = 'info';
        } else {
            headline = 'PYQ Approved (Contributor auto-sync skipped — check Contributors tab)';
            toastVariant = 'warning';
        }

        const pointsNote = result.awarded
            ? '+' + result.points + ' points credited. Balance: ' + result.total + '.'
            : 'Points were already awarded for this submission, so nothing extra was credited. Balance: ' + result.total + '.';
        const statusMessage = headline + ' — ' + pointsNote;

        showAdminToast(statusMessage, toastVariant);
        alert(statusMessage);
    } catch (error) {
        console.error('Error approving submission:', error);
        showAdminToast('Could not approve this submission: ' + error.message, 'danger');
        alert('Could not approve this submission: ' + error.message);
    } finally {
        submissionActionBusy.delete(docId);
        loadPendingUploads();
    }
}

async function rejectSubmission(docId) {
    if (!requireAdminForReview()) return;
    if (submissionActionBusy.has(docId)) return;

    const submission = allData.pendingUploads.find(item => item.id === docId);
    if (!submission) {
        alert('Submission not found — refresh the review queue.');
        return;
    }

    if (submission.pointsAwarded === true || submission.pointsTransactionId) {
        alert('This submission was already approved and rewarded. Points are never removed — leaving it as approved.');
        return;
    }

    const reason = prompt('Reject this submission? No points will be awarded.\n\nOptional reason (stored on the record):', '');
    if (reason === null) return; // cancelled

    submissionActionBusy.add(docId);
    setSubmissionCardBusy(docId, true);

    try {
        await db.collection('pendingUploads').doc(docId).update({
            status: 'rejected',
            reviewedAt: firebase.firestore.FieldValue.serverTimestamp(),
            reviewedBy: currentAdmin.email || '',
            reviewedByUid: currentAdmin.uid || '',
            rejectionReason: reason.trim().slice(0, 300) || null
        });
        // Remove any previously recorded SHA-256 hash from `pyqs:hashes` on rejection.
        const rejectedHash = submission.sha256 || submission.fileSha256 || '';
        if (rejectedHash) {
            syncPaperHashIndex('remove', { hash: rejectedHash, id: docId });
        }
        // Fire-and-forget outcome email — the rejection above already
        // succeeded, so a notification failure must not surface as an error.
        notifyReviewStatusEmail('rejected', submission, { reason: reason.trim().slice(0, 300) || '' });
        alert('Submission rejected. No points were awarded.');
    } catch (error) {
        console.error('Error rejecting submission:', error);
        alert('Could not reject this submission: ' + error.message);
    } finally {
        submissionActionBusy.delete(docId);
        loadPendingUploads();
    }
}

// Global functions for onclick
window.downloadPendingFile = downloadPendingFile;
window.previewPendingFile = previewPendingFile;
window.invalidateDuplicateIndex = invalidateDuplicateIndex;
window.deletePendingUpload = deletePendingUpload;
window.approveSubmission = approveSubmission;
window.rejectSubmission = rejectSubmission;
window.filterSubmissions = filterSubmissions;

// Lazy loading functions - only load data when section is expanded
let pyqsLoaded = false;
let syllabusLoaded = false;
let pendingLoaded = false;
let usersLoaded = false;

window.loadPyqsOnDemand = function() {
    if (pyqsLoaded) return;
    pyqsLoaded = true;
    
    db.collection('pyqs').get()
        .then(pyqSnap => {
            allData.pyqs = pyqSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
            document.getElementById('pyqsCount').textContent = allData.pyqs.length;
            renderPyqs();
        })
        .catch(error => {
            console.error('Error loading PYQs:', error);
            document.getElementById('pyqsList').innerHTML = '<div class="alert alert-danger">Error loading PYQs</div>';
        });
};

window.loadPendingOnDemand = function() {
    if (pendingLoaded) {
        // Already in memory (the dashboard loads it) — just re-render so the
        // duplicate hints appear, without reading the collection again.
        renderPendingUploads(allData.pendingUploads);
        return;
    }
    pendingLoaded = true;
    loadPendingUploads();
};

window.loadUsersOnDemand = function() {
    if (usersLoaded) return;
    usersLoaded = true;

    db.collection('users').orderBy('createdAt', 'desc').get()
        .then(snapshot => {
            allData.users = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
            document.getElementById('usersCount').textContent = allData.users.length;
            renderUsers();
        })
        .catch(error => {
            console.error('Error loading users:', error);
            const list = document.getElementById('usersList');
            if (list) {
                list.innerHTML = '<div class="alert alert-danger">Error loading users</div>';
            }
        });
};
// Contributor Management Functions
let contributorsLoaded = false;

window.loadContributorsOnDemand = function() {
    if (contributorsLoaded) return;
    contributorsLoaded = true;
    loadContributors();
};

function loadContributors() {
    db.collection('contributors').orderBy('name').get()
        .then(snapshot => {
            const contributors = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
            allData.contributors = contributors;
            contributorsLoaded = true;
            renderContributors(contributors);
            updateDashboardStats();
        })
        .catch(error => {
            console.error('Error loading contributors:', error);
            document.getElementById('contributorsList').innerHTML = '<div class="alert alert-danger">Error loading contributors</div>';
        });
}

function renderContributors(contributors) {
    const list = document.getElementById('contributorsList');
    if (!list) return;

    if (!contributors.length) {
        list.innerHTML = '<div class="resource-empty">No contributors yet. Approve a pending PYQ submission or add one manually above.</div>';
        updateDashboardStats();
        return;
    }

    list.innerHTML = contributors.map(contributor => {
        const parsed = parseContributorDisplay(
            contributor.name || '',
            contributor.course || contributor.branch || contributor.department || ''
        );
        const avatar = (contributor.avatar && String(contributor.avatar).trim()) || getContributorInitials(parsed.name);
        const safeId = escapeHtml(String(contributor.id || ''));
        const sourcePill = contributor.source === 'auto-approval'
            ? '<span class="resource-pill">Auto-added</span>'
            : '<span class="resource-pill">Legacy / Manual</span>';
        const maskedEmail = contributor.email
            ? (window.DSMNRUPoints && typeof window.DSMNRUPoints.maskRewardEmail === 'function'
                ? window.DSMNRUPoints.maskRewardEmail(contributor.email)
                : '')
            : '';
        const emailPill = maskedEmail
            ? `<span class="resource-pill" title="Stored privately for deduplication — never exposed publicly"><i class="fas fa-lock me-1" aria-hidden="true"></i>${escapeHtml(maskedEmail)}</span>`
            : '';
        return `
        <article class="resource-card">
            <div class="resource-top">
                <div class="d-flex align-items-start gap-3">
                    <div class="contributor-avatar-small">${escapeHtml(avatar)}</div>
                    <div>
                        <div class="resource-kicker">Contributor</div>
                        <h5 class="resource-title">${escapeHtml(parsed.formattedName)}</h5>
                        <div class="resource-meta">
                            <span class="resource-pill">${escapeHtml(contributor.role || 'PYQs Provider')}</span>
                            ${sourcePill}
                            ${emailPill}
                        </div>
                    </div>
                </div>
                <div class="resource-actions">
                    <button type="button" class="btn btn-sm btn-outline-primary" onclick="editContributor('${safeId}')">
                        <i class="fas fa-edit me-1"></i>Edit
                    </button>
                    <button type="button" class="btn btn-sm btn-outline-danger" onclick="deleteContributor('${safeId}')">
                        <i class="fas fa-trash me-1"></i>Delete
                    </button>
                </div>
            </div>
        </article>
        `;
    }).join('');

    updateDashboardStats();
}

function getContributorInitials(name) {
    if (window.DSMNRUPoints && typeof window.DSMNRUPoints.contributorInitials === 'function') {
        return window.DSMNRUPoints.contributorInitials(name);
    }
    const parsed = parseContributorDisplay(name, '');
    return parsed.name
        .trim()
        .split(/\s+/)
        .filter(part => part.length)
        .map(part => (part.replace(/[^a-zA-Z0-9]/g, '')[0] || '').toUpperCase())
        .filter(Boolean)
        .join('')
        .slice(0, 4) || 'SC';
}

const allowedContributorRoles = [
    'PYQs Provider',
    'Syllabus Provider',
    'PYQs + Syllabus Provider'
];

window.editContributor = function(id, legacyName, legacyAvatar, legacyRole) {
    const existing = (allData.contributors || []).find(c => c.id === id) || {};
    const existingParsed = parseContributorDisplay(existing.name || legacyName || '', existing.course || '');
    const currentRole = existing.role || legacyRole || 'PYQs Provider';

    const newName = prompt('Edit name:', existingParsed.name);
    if (newName === null) return;

    const newCourse = prompt('Edit course (optional, e.g., B.Tech or B.A. — leave blank for none):', existingParsed.course || '');
    if (newCourse === null) return;

    const newRole = prompt('Edit role (PYQs Provider / Syllabus Provider / PYQs + Syllabus Provider):', currentRole);
    if (newRole === null) return;

    const updatedParsed = parseContributorDisplay(newName, newCourse);
    const trimmedName = updatedParsed.name;
    const trimmedCourse = updatedParsed.course;
    const trimmedRole = newRole.trim();
    const newAvatar = getContributorInitials(trimmedName);

    if (!newName.trim() || !trimmedName || !newAvatar || !trimmedRole) {
        alert('Name and role are required');
        return;
    }

    if (!allowedContributorRoles.includes(trimmedRole)) {
        alert('Please enter a valid role');
        return;
    }

    // Merge preserves private deduplication `email`, `points`, `contributions`, and `source`.
    db.collection('contributors').doc(id).set({
        name: trimmedName,
        course: trimmedCourse,
        avatar: newAvatar,
        role: trimmedRole,
        updatedAt: new Date().toISOString()
    }, { merge: true })
    .then(() => {
        loadContributors();
        invalidateApiCache();
        showAdminToast('Updated contributor: ' + updatedParsed.formattedName, 'success');
    })
    .catch(error => {
        console.error('Error updating contributor:', error);
        alert('Error updating contributor: ' + error.message);
    });
};

window.deleteContributor = function(id, legacyName) {
    const existing = (allData.contributors || []).find(c => c.id === id);
    const label = existing
        ? parseContributorDisplay(existing.name || '', existing.course || '').formattedName
        : (legacyName || 'this contributor');
    if (confirm(`Are you sure you want to delete ${label}?`)) {
        db.collection('contributors').doc(id).delete()
            .then(() => {
                loadContributors();
                invalidateApiCache();
                showAdminToast('Deleted contributor: ' + label, 'info');
            })
            .catch(error => {
                console.error('Error deleting contributor:', error);
                alert('Error deleting contributor: ' + error.message);
            });
    }
};

document.addEventListener('DOMContentLoaded', function() {
    // Optional manual contributor form submission (fallback for manual corrections)
    const addContributorForm = document.getElementById('addContributorForm');
    if (addContributorForm) {
        const nameInput = document.getElementById('contributorName');
        const courseInput = document.getElementById('contributorCourse');
        const emailInput = document.getElementById('contributorEmail');
        const avatarInput = document.getElementById('contributorAvatar');
        const roleInput = document.getElementById('contributorRole');

        if (nameInput && avatarInput) {
            nameInput.addEventListener('input', function() {
                const initials = getContributorInitials(nameInput.value);
                avatarInput.value = initials;
            });
        }

        addContributorForm.addEventListener('submit', async function(e) {
            e.preventDefault();

            const rawName = nameInput.value.trim();
            const rawCourse = courseInput ? courseInput.value.trim() : '';
            const rawEmail = emailInput ? emailInput.value.trim() : '';
            const normalizedEmail = rawEmail
                ? (window.DSMNRUPoints ? window.DSMNRUPoints.normalizeRewardEmail(rawEmail) : rawEmail.toLowerCase())
                : '';
            const parsed = parseContributorDisplay(rawName, rawCourse);
            const name = parsed.name;
            const course = parsed.course;
            const avatar = getContributorInitials(name);
            const role = roleInput.value;

            if (!rawName || !name || !avatar || !role) {
                alert('Please fill all required fields');
                return;
            }

            if (normalizedEmail && window.DSMNRUPoints && !window.DSMNRUPoints.isValidRewardEmail(normalizedEmail)) {
                alert('Please enter a valid email address (or leave Email blank).');
                return;
            }

            if (!allowedContributorRoles.includes(role)) {
                alert('Please select a valid role');
                return;
            }

            try {
                if (normalizedEmail) {
                    const dup = await db.collection('contributors').where('email', '==', normalizedEmail).limit(1).get();
                    if (dup && !dup.empty) {
                        const existingDoc = dup.docs[0];
                        const existingData = existingDoc.data() || {};
                        const existingParsed = parseContributorDisplay(existingData.name || '', existingData.course || '');
                        if (!existingParsed.course && course) {
                            await db.collection('contributors').doc(existingDoc.id).set({
                                course: course,
                                updatedAt: new Date().toISOString()
                            }, { merge: true });
                            addContributorForm.reset();
                            loadContributors();
                            invalidateApiCache();
                            purgeContributorsEdgeCache();
                            showAdminToast('Contributor already exists — skipped duplicate; filled missing course (' + course + ').', 'info');
                            return;
                        }
                        showAdminToast('Contributor with this email already exists — skipped duplicate.', 'info');
                        alert('A contributor with this email already exists (' + existingParsed.formattedName + '). Duplicate skipped.');
                        return;
                    }
                }

                const nowIso = new Date().toISOString();
                const docData = {
                    name: name,
                    course: course,
                    avatar: avatar,
                    role: role,
                    source: 'manual',
                    createdAt: nowIso,
                    updatedAt: nowIso
                };
                if (normalizedEmail) {
                    docData.email = normalizedEmail;
                }

                await db.collection('contributors').add(docData);
                addContributorForm.reset();
                loadContributors();
                invalidateApiCache();
                purgeContributorsEdgeCache();
                showAdminToast('Contributor added (' + parsed.formattedName + ')', 'success');
            } catch (error) {
                console.error('Error adding contributor:', error);
                alert('Error adding contributor: ' + error.message);
            }
        });
    }

});

// Contributor edits/removals removed from admin panel.

// ===================== FEEDBACK MANAGEMENT =====================

let allFeedback = [];
let feedbackLoaded = false;
let feedbackFilter = 'all';

function loadFeedbackOnDemand() {
    if (feedbackLoaded) return;
    feedbackLoaded = true;
    loadFeedback();
}

function loadFeedback() {
    db.collection('feedback')
        .orderBy('createdAt', 'desc')
        .get()
        .then(snap => {
            allFeedback = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
            allData.feedback = allFeedback;
            updateDashboardStats();
            updateFeedbackCount();
            renderFeedback();
        })
        .catch(error => {
            console.error('Error loading feedback:', error);
            document.getElementById('feedbackList').innerHTML = '<div class="resource-empty">Error loading feedback.</div>';
        });
}

function updateFeedbackCount() {
    const newCount = allFeedback.filter(f => f.status === 'new').length;
    document.getElementById('feedbackHeaderCount').textContent = allFeedback.length;
}

function filterFeedback(type) {
    feedbackFilter = type;
    // update active button UI
    document.querySelectorAll('.feedback-filter-btn').forEach(btn => {
        const isActive = btn.getAttribute('data-filter') === type;
        btn.classList.toggle('active', isActive);
        btn.classList.toggle('btn-primary', isActive);
        btn.classList.toggle('btn-outline-danger', !isActive && btn.getAttribute('data-filter')==='takedown');
        btn.classList.toggle('btn-outline-warning', !isActive && btn.getAttribute('data-filter')==='broken_link');
        btn.classList.toggle('btn-outline-info', !isActive && btn.getAttribute('data-filter')==='pyq_request');
        btn.classList.toggle('btn-outline-light', !isActive && (btn.getAttribute('data-filter')==='all' || btn.getAttribute('data-filter')==='new'));
    });
    renderFeedback();
}
window.filterFeedback = filterFeedback;
window.loadFeedback = loadFeedback;
window.loadFeedbackOnDemand = loadFeedbackOnDemand;
window.markFeedbackAsResolved = markFeedbackAsResolved;
window.deleteFeedback = deleteFeedback;

function clearResolvedFeedback() {
    const resolved = allFeedback.filter(f => f.status === 'resolved');
    if (!resolved.length) { alert('No resolved items to clear.'); return; }
    if (!confirm(`Delete ${resolved.length} resolved feedback items?`)) return;
    const batch = db.batch();
    resolved.forEach(f => batch.delete(db.collection('feedback').doc(f.id)));
    batch.commit().then(() => {
        allFeedback = allFeedback.filter(f => f.status !== 'resolved');
        allData.feedback = allFeedback;
        updateDashboardStats();
        renderFeedback();
        loadFeedbackCount();
        alert('Resolved feedback cleared.');
    }).catch(e => alert('Error: '+e.message));
}
window.clearResolvedFeedback = clearResolvedFeedback;

// ── Admin Content Library Search ──
function renderPyqsFiltered(filtered) {
    const list = document.getElementById('pyqsList');
    if (!list) return;
    if (!filtered.length) {
        list.innerHTML = '<div class="resource-empty">No PYQs added yet.</div>';
        return;
    }
    list.innerHTML = filtered.map((pyq) => {
        const primaryFile = normalizeStoredLink(pyq.file || pyq.server1);
        const secondaryFile = normalizeStoredLink(pyq.file2 || pyq.server2);
        return `
        <article class="resource-card">
            <div class="resource-top">
                <div>
                    <div class="resource-kicker">${escapeHtml(DSMNRUDocumentTypes.label(pyq.type))}</div>
                    <h5 class="resource-title">${escapeHtml(pyq.title)}</h5>
                    <div class="resource-meta">
                        ${pyq.course ? `<span class="resource-pill">${escapeHtml(pyq.course)}</span>` : ''}
                        ${pyq.semester ? `<span class="resource-pill">${escapeHtml(pyq.semester)} sem</span>` : ''}
                        ${pyq.session ? `<span class="resource-pill">${escapeHtml(pyq.session)} session</span>` : ''}
                    </div>
                </div>
                <div class="resource-actions">
                    ${primaryFile ? `<button class="btn btn-sm btn-outline-light" onclick='copyToClipboard(${JSON.stringify(primaryFile)})'>Copy Server 1</button>` : ''}
                    ${secondaryFile ? `<button class="btn btn-sm btn-outline-light" onclick='copyToClipboard(${JSON.stringify(secondaryFile)})'>Copy Server 2</button>` : ''}
                    <button class="btn btn-sm btn-outline-primary" onclick="editPyqById('${pyq.id}')">Edit</button>
                    <button class="btn btn-sm btn-outline-danger" onclick="deletePyqById('${pyq.id}')">Delete</button>
                </div>
            </div>
            <div class="resource-detail">
                <div>Server 1: ${escapeHtml(primaryFile)}</div>
                <div>Server 2: ${escapeHtml(secondaryFile || 'null')}</div>
            </div>
        </article>
    `;
    }).join('');
}
function setupAdminPyqSearch() {
    const input = document.getElementById('adminPyqSearch');
    if (!input) return;
    // Debounce: previously every keystroke rebuilt the entire PYQ table as one
    // giant innerHTML string (a long task that scales with collection size).
    let searchTimer = null;
    function runAdminSearch() {
        const q = input.value.toLowerCase().trim();
        if (!q) { renderPyqs(); return; }
        const filtered = allData.pyqs.filter(p =>
            String(p.title||'').toLowerCase().includes(q) ||
            String(p.course||'').toLowerCase().includes(q) ||
            String(p.semester||'').toLowerCase().includes(q) ||
            String(p.session||'').toLowerCase().includes(q)
        );
        const list = document.getElementById('pyqsList');
        if (!list) return;
        if (!filtered.length) { list.innerHTML = '<div class="resource-empty">No matches for “'+escapeHtml(q)+'”.</div>'; return; }
        // Cap rendered rows so a very broad match cannot render thousands of
        // cards at once; the filter still narrows on further typing.
        const MAX_RENDERED = 200;
        renderPyqsFiltered(filtered.slice(0, MAX_RENDERED));
        if (filtered.length > MAX_RENDERED) {
            const note = document.createElement('div');
            note.className = 'resource-empty';
            note.style.marginTop = '0.75rem';
            note.textContent = `Showing first ${MAX_RENDERED} of ${filtered.length} matches — keep typing to narrow.`;
            list.appendChild(note);
        }
    }
    input.addEventListener('input', function() {
        if (searchTimer) clearTimeout(searchTimer);
        searchTimer = setTimeout(runAdminSearch, 220);
    });
}

function renderFeedback() {
    const list = document.getElementById('feedbackList');
    if (!list) return;

    let filtered = allFeedback;
    
    const takedownTypes = new Set(['copyright_takedown', 'privacy_takedown', 'prohibited_content', 'grievance']);
    const takedownLabels = {
        copyright_takedown: 'COPYRIGHT TAKEDOWN',
        privacy_takedown: 'PRIVACY / PII TAKEDOWN',
        prohibited_content: 'PROHIBITED CONTENT REPORT',
        grievance: 'GRIEVANCE REDRESSAL'
    };

    if (feedbackFilter === 'takedown') {
        filtered = allFeedback.filter(f => takedownTypes.has(f.type));
    } else if (feedbackFilter === 'broken_link') {
        filtered = allFeedback.filter(f => f.type === 'broken_link');
    } else if (feedbackFilter === 'pyq_request') {
        filtered = allFeedback.filter(f => f.type === 'pyq_request');
    } else if (feedbackFilter === 'new') {
        filtered = allFeedback.filter(f => f.status === 'new');
    }

    if (!filtered.length) {
        list.innerHTML = '<div class="resource-empty">No feedback items to display.</div>';
        return;
    }

    list.innerHTML = filtered.map(feedback => {
        const createdDate = feedback.createdAt
            ? (typeof feedback.createdAt.toDate === 'function'
                ? new Date(feedback.createdAt.toDate()).toLocaleString()
                : new Date(feedback.createdAt).toLocaleString())
            : 'Unknown';
        const isNew = feedback.status === 'new';
        const isTakedown = takedownTypes.has(feedback.type);
        const isBroken = feedback.type === 'broken_link';

        let content = '';
        if (isTakedown) {
            content = `
                <div class="resource-kicker text-danger"><i class="fas fa-gavel me-1" aria-hidden="true"></i>${takedownLabels[feedback.type] || 'TAKEDOWN / GRIEVANCE'} · SLA 24h ack / 15d max</div>
                <p class="resource-title"><strong>Document / Subject:</strong> ${escapeHtml(feedback.title || 'N/A')}</p>
                ${feedback.complainantName ? `<p class="resource-detail"><strong>Complainant:</strong> ${escapeHtml(feedback.complainantName)}</p>` : ''}
                <p class="resource-detail"><strong>Course:</strong> ${escapeHtml(feedback.course || 'General')}</p>
                ${feedback.paperUrl ? `<p class="resource-detail"><strong>Reference URL:</strong> <code>${escapeHtml(feedback.paperUrl)}</code></p>` : ''}
                <p class="resource-detail"><strong>Details:</strong> ${escapeHtml(feedback.details || '')}</p>
                ${feedback.email ? `<p class="resource-detail"><strong>Contact Email:</strong> <code>${escapeHtml(feedback.email)}</code></p>` : ''}
            `;
        } else if (isBroken) {
            content = `
                <div class="resource-kicker">BROKEN LINK REPORT</div>
                <p class="resource-title"><strong>Document:</strong> ${escapeHtml(feedback.title || 'N/A')}</p>
                <p class="resource-detail"><strong>Course:</strong> ${escapeHtml(feedback.course || 'N/A')}</p>
                <p class="resource-detail"><strong>Issue:</strong> ${escapeHtml(feedback.details || '')}</p>
                ${feedback.email ? `<p class="resource-detail"><strong>Reporter Email:</strong> <code>${escapeHtml(feedback.email)}</code></p>` : ''}
            `;
        } else {
            content = `
                <div class="resource-kicker">PYQ REQUEST</div>
                <p class="resource-title"><strong>Subject:</strong> ${escapeHtml(feedback.subject || 'N/A')}</p>
                <p class="resource-detail"><strong>Course:</strong> ${escapeHtml(feedback.course || 'N/A')}</p>
                <p class="resource-detail"><strong>Semester:</strong> ${escapeHtml(feedback.semester || 'N/A')}</p>
                <p class="resource-detail"><strong>Session:</strong> ${escapeHtml(feedback.session || 'N/A')}</p>
                ${feedback.email ? `<p class="resource-detail"><strong>Requester Email:</strong> <code>${escapeHtml(feedback.email)}</code></p>` : ''}
            `;
        }

        return `
            <div class="resource-card"${isTakedown ? ' style="border-color: rgba(248,113,113,0.45);"' : ''}>
                <div class="resource-top">
                    <div>
                        ${content}
                    </div>
                    <div class="resource-actions">
                        ${isTakedown ? `<span class="badge bg-danger me-1">Priority</span>` : ''}
                        ${isNew ? `<span class="badge bg-warning text-dark">New</span>` : ''}
                    </div>
                </div>
                <div class="resource-meta mt-2">
                    <span class="resource-pill"><i class="fas fa-calendar"></i> ${createdDate}</span>
                    ${feedback.userEmail ? `<span class="resource-pill"><i class="fas fa-envelope"></i> ${escapeHtml(feedback.userEmail)}</span>` : ''}
                    <span class="resource-pill"><i class="fas fa-tag"></i> ${feedback.status || 'unknown'}</span>
                </div>
                <div class="resource-actions mt-3">
                    ${isNew ? `<button class="btn btn-sm btn-outline-primary" onclick="markFeedbackAsResolved('${feedback.id}')"><i class="fas fa-check"></i> Mark Resolved</button>` : ''}
                    <button class="btn btn-sm btn-outline-danger" onclick="deleteFeedback('${feedback.id}')"><i class="fas fa-trash"></i> Delete</button>
                </div>
            </div>
        `;
    }).join('');
}

function markFeedbackAsResolved(feedbackId) {
    if (confirm('Mark this feedback as resolved?')) {
        db.collection('feedback').doc(feedbackId).update({
            status: 'resolved'
        }).then(() => {
            loadFeedback();
        }).catch(error => {
            console.error('Error updating feedback:', error);
            alert('Error updating feedback status.');
        });
    }
}

function deleteFeedback(feedbackId) {
    if (confirm('Delete this feedback item?')) {
        db.collection('feedback').doc(feedbackId).delete().then(() => {
            loadFeedback();
        }).catch(error => {
            console.error('Error deleting feedback:', error);
            alert('Error deleting feedback.');
        });
    }
}

function escapeHtml(str) {
    const map = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#039;'
    };
    return String(str).replace(/[&<>"']/g, m => map[m]);
}
// auto-init admin search after DOM ready
document.addEventListener('DOMContentLoaded', function(){ 
    try { setupAdminPyqSearch(); } catch(e){}
    // also init feedback filter active state
    try { 
        const firstBtn = document.querySelector('.feedback-filter-btn[data-filter="all"]');
        if (firstBtn) firstBtn.classList.add('active');
    } catch(e){}
});
// ══════════════════════════════════════════════════════════════════════
// ADMIN NAVIGATION — persistent sidebar + focused views
// ──────────────────────────────────────────────────────────────────────
// Information architecture only: every workspace below reuses the existing
// loaders and renderers (no data logic is duplicated). Each view fetches its
// own data the first time it is opened, so the dashboard stays lightweight.
// ══════════════════════════════════════════════════════════════════════

const ADMIN_VIEWS = {
    'dashboard':     { title: 'Dashboard',    load: function () { loadDashboardOverview(); } },
    'pyqs':          { title: 'All PYQs',     load: function () { window.loadPyqsOnDemand(); } },
    'add-pyq':       { title: 'Add PYQ' },
    'bulk-import':   { title: 'Bulk Import' },
    'review':        { title: 'Review Queue', load: function () { window.loadPendingOnDemand(); } },
    'contributors':  { title: 'Contributors', load: function () { window.loadContributorsOnDemand(); } },
    'users':         { title: 'Users',        load: function () { window.loadUsersOnDemand(); } },
    'feedback':      { title: 'Feedback',     load: function () { window.loadFeedbackOnDemand(); } },
    'notifications': { title: 'Notifications', load: function () { renderNotificationsView(); } },
    'rewards':       { title: 'Rewards',      load: function () { loadRewards(); } },
    'settings':      { title: 'Settings',     load: function () { renderSettings(); } }
};
let currentAdminView = null;

function showAdminView(name, options) {
    const opts = options || {};
    const view = ADMIN_VIEWS[name] ? name : 'dashboard';

    document.querySelectorAll('.admin-view').forEach(section => {
        section.classList.toggle('active', section.getAttribute('data-view') === view);
    });
    document.querySelectorAll('.admin-nav-item').forEach(item => {
        item.classList.toggle('active', item.getAttribute('data-view') === view);
    });

    const titleEl = document.getElementById('adminPageTitle');
    if (titleEl) titleEl.textContent = ADMIN_VIEWS[view].title;
    document.title = ADMIN_VIEWS[view].title + ' · DSMNRU Admin';
    currentAdminView = view;
    closeAdminSidebar();

    if (!opts.skipHash && window.location.hash !== '#' + view) {
        try { window.history.replaceState(null, '', '#' + view); }
        catch (error) { window.location.hash = view; }
    }

    const loader = ADMIN_VIEWS[view].load;
    if (typeof loader === 'function') {
        try { loader(); } catch (error) { console.error('Could not load "' + view + '":', error); }
    }
    window.scrollTo(0, 0);
}

function toggleAdminSidebar() {
    document.body.classList.toggle('admin-nav-open');
}

function closeAdminSidebar() {
    document.body.classList.remove('admin-nav-open');
}

function setNavBadge(id, value) {
    const el = document.getElementById(id);
    if (!el) return;
    const count = Number(value) || 0;
    el.textContent = count > 99 ? '99+' : String(count);
    el.classList.toggle('is-zero', count === 0);
}

function setAdminText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
}

function setAdminIdentity(user) {
    const email = (user && user.email) || '—';
    setAdminText('adminSignedInEmail', email);
    setAdminText('settingsAdminEmail', email);
}

// ── Dashboard: overview only, two bounded reads ───────────────────────
// 1) pending submissions (the action-critical collection, same bounded query
//    the Review Queue uses)  2) recent/total PYQs from the Worker API, which
//    is edge/KV cached and costs zero Firestore reads.
let dashboardOverviewRequested = false;
let knownPyqTotal = null;

function loadDashboardOverview(force) {
    if (dashboardOverviewRequested && !force) {
        renderRecentSubmissions();
        return;
    }
    dashboardOverviewRequested = true;
    renderRecentPyqs();
    Promise.resolve(loadPendingUploads())
        .then(function () {
            // The queue data is already in memory — opening the Review Queue
            // workspace does not need to read the collection again.
            pendingLoaded = true;
            renderRecentSubmissions();
        })
        .catch(error => console.error('Dashboard: could not load submissions:', error.message));
}

function renderRecentSubmissions() {
    const el = document.getElementById('recentSubmissionsList');
    if (!el) return;
    const pending = (allData.pendingUploads || []).filter(item => submissionStatusOf(item) === 'pending');
    if (!pending.length) {
        el.innerHTML = '<div class="resource-empty">Nothing waiting for review.</div>';
        return;
    }
    el.innerHTML = pending.slice(0, 5).map(item => {
        const when = uploadTimestampValue(item);
        return `<article class="resource-card compact-card">
                    <div class="resource-title-sm">${escapeHtml(item.title || 'Untitled')}</div>
                    <div class="resource-meta">
                        <span class="resource-pill">${escapeHtml(item.course || 'no course')}</span>
                        <span class="resource-pill">${escapeHtml(item.semester || 'no semester')}</span>
                    </div>
                    <div class="resource-detail">${escapeHtml(submissionEmailOf(item) || 'no email')}${when ? ' • ' + escapeHtml(new Date(when).toLocaleString()) : ''}</div>
                </article>`;
    }).join('');
}

function renderRecentPyqs() {
    const el = document.getElementById('recentPyqsList');
    if (!el) return;
    fetch(`${API_BASE_URL}/homepage`, { headers: { Accept: 'application/json' } })
        .then(response => {
            if (!response.ok) throw new Error('HTTP ' + response.status);
            return response.json();
        })
        .then(data => {
            const recent = (data && data.recent) || [];
            const stats = (data && data.stats) || {};
            if (stats && Number.isFinite(Number(stats.totalPyqs))) {
                knownPyqTotal = Number(stats.totalPyqs);
                updateDashboardStats();
            }
            if (!recent.length) {
                el.innerHTML = '<div class="resource-empty">No published PYQs yet.</div>';
                return;
            }
            el.innerHTML = recent.map(pyq => `<article class="resource-card compact-card">
                    <div class="resource-title-sm">
                        <a href="paper.html?id=${encodeURIComponent(pyq.id)}" target="_blank" rel="noopener">${escapeHtml(pyq.title || 'Untitled')}</a>
                    </div>
                    <div class="resource-meta">
                        <span class="resource-pill">${escapeHtml(pyq.course || '—')}</span>
                        <span class="resource-pill">${escapeHtml(pyq.semester || '—')}</span>
                        ${pyq.session ? `<span class="resource-pill">${escapeHtml(pyq.session)}</span>` : ''}
                    </div>
                </article>`).join('');
        })
        .catch(error => {
            console.warn('Dashboard: Worker API unavailable:', error.message);
            el.innerHTML = '<div class="resource-empty">Could not reach the Worker API — open “All PYQs” to read from Firestore.</div>';
        });
}

/** KPI cards for the collections we deliberately do NOT load on the dashboard. */
function loadDashboardCount(kind) {
    if (kind === 'users') window.loadUsersOnDemand();
    else if (kind === 'contributors') window.loadContributorsOnDemand();
    else if (kind === 'feedback') window.loadFeedbackOnDemand();
    updateStatLoadButtons();
}

function updateStatLoadButtons() {
    [['users', usersLoaded], ['contributors', contributorsLoaded], ['feedback', feedbackLoaded]].forEach(pair => {
        const btn = document.querySelector('.stat-link[data-load-count="' + pair[0] + '"]');
        if (btn) btn.style.display = pair[1] ? 'none' : '';
    });
}

// ── Rewards: read-only view over the points ledger ────────────────────
let rewardsLoaded = false;

function loadRewards(force) {
    if (rewardsLoaded && !force) return;
    rewardsLoaded = true;
    const txEl = document.getElementById('rewardTxList');
    const accountEl = document.getElementById('rewardAccountsList');
    [txEl, accountEl].forEach(el => { if (el) el.innerHTML = '<div class="resource-empty">Loading…</div>'; });

    Promise.all([
        db.collection('point_transactions').orderBy('createdAt', 'desc').limit(25).get(),
        db.collection('reward_accounts').get()
    ]).then(results => {
        const transactions = results[0].docs.map(doc => ({ id: doc.id, ...doc.data() }));
        const accounts = results[1].docs.map(doc => ({ id: doc.id, ...doc.data() }));

        const totalPoints = accounts.reduce((sum, account) => sum + (Number(account.points) || 0), 0);
        const linked = accounts.filter(account => account.uid).length;
        setAdminText('rewardPointsIssued', String(totalPoints));
        setAdminText('rewardAccountsCount', String(accounts.length));
        setAdminText('rewardLinkedCount', String(linked));
        setAdminText('rewardTxChip', transactions.length + ' latest');
        setAdminText('rewardAccountsChip', accounts.length + ' balances');

        if (txEl) {
            txEl.innerHTML = transactions.length
                ? transactions.map(tx => {
                    const when = rewardWhenValue(tx.createdAt);
                    return `<article class="resource-card compact-card">
                        <div class="resource-title-sm"><span class="reward-amount">+${escapeHtml(Number(tx.amount) || 0)}</span> ${escapeHtml(tx.email || 'unknown email')}</div>
                        <div class="resource-detail">${escapeHtml(tx.type || 'REWARD')}${when ? ' • ' + escapeHtml(when) : ''}${tx.submissionId ? ' • submission <code>' + escapeHtml(tx.submissionId) + '</code>' : ''}</div>
                    </article>`;
                }).join('')
                : '<div class="resource-empty">No rewards issued yet.</div>';
        }

        if (accountEl) {
            const sorted = accounts.slice().sort((a, b) => (Number(b.points) || 0) - (Number(a.points) || 0));
            accountEl.innerHTML = sorted.length
                ? sorted.map(account => `<article class="resource-card compact-card">
                        <div class="resource-title-sm">${escapeHtml(account.email || account.id)}</div>
                        <div class="resource-meta">
                            <span class="resource-pill"><strong>${escapeHtml(Number(account.points) || 0)}</strong> pts</span>
                            <span class="resource-pill">${account.uid ? 'linked to account' : 'no account yet'}</span>
                        </div>
                    </article>`).join('')
                : '<div class="resource-empty">No reward accounts yet.</div>';
        }
    }).catch(error => {
        console.error('Rewards: load failed:', error);
        const message = '<div class="alert alert-danger mb-0">Could not load rewards: ' + escapeHtml(error.message) + '</div>';
        if (txEl) txEl.innerHTML = message;
        if (accountEl) accountEl.innerHTML = '';
        rewardsLoaded = false;
    });
}

function rewardWhenValue(value) {
    if (!value) return '';
    if (typeof value.toDate === 'function') {
        const date = value.toDate();
        return Number.isFinite(date.getTime()) ? date.toLocaleString() : '';
    }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toLocaleString() : '';
}

// ── Settings: existing utilities only ─────────────────────────────────
function renderSettings() {
    setAdminIdentity(currentAdmin);
    const signedIn = !!(auth && auth.currentUser);
    setAdminText(
        'settingsApiCacheStatus',
        signedIn
            ? 'Firebase admin token will be verified by the Worker'
            : 'Sign in as an admin to invalidate the cache'
    );
}

async function runCacheInvalidation() {
    if (!auth || !auth.currentUser) {
        alert('Sign in as an admin first. The Worker accepts only a Firebase ID token with the admin claim.');
        return;
    }
    const invalidated = await invalidateApiCache();
    if (invalidated) {
        alert('Cache invalidation requested — the Worker will rebuild its index in the background.');
    } else {
        alert('Cache invalidation was rejected. Confirm this Firebase user has the admin claim, then try again.');
    }
}

// ── Notifications: send an FCM topic push from the Worker ───────────
// The Android app subscribes to the single `all_users` topic; the Worker
// verifies the admin Firebase ID token server-side before dispatching.
// This form only drives that one server endpoint — no token storage, no
// campaign system, no extra collections.

function escapeNotificationText(value) {
    return escapeHtml(String(value || ''));
}

function renderNotificationsPreview() {
    const titleEl = document.getElementById('notificationPreviewTitle');
    const bodyEl = document.getElementById('notificationPreviewBody');
    const pathEl = document.getElementById('notificationPreviewPath');
    if (!titleEl || !bodyEl || !pathEl) return;

    const title = (document.getElementById('notificationTitle') || {}).value || '';
    const body = (document.getElementById('notificationBody') || {}).value || '';
    const path = (document.getElementById('notificationPath') || {}).value || '';

    titleEl.textContent = title.trim() || 'Notification Title';
    titleEl.classList.toggle('is-placeholder', !title.trim());
    bodyEl.textContent = body.trim() || 'Message preview appears here as you type…';
    bodyEl.classList.toggle('is-placeholder', !body.trim());
    pathEl.textContent = path.trim() ? 'Tap → ' + path.trim() : 'No deep link';
    pathEl.classList.toggle('is-placeholder', !path.trim());
}

function renderNotificationsView() {
    renderNotificationsPreview();
    // Keep the result state visible if the admin navigates away and back.
}

function showNotificationError(message) {
    const errorEl = document.getElementById('notificationError');
    const successEl = document.getElementById('notificationSuccess');
    if (!errorEl) return;
    errorEl.textContent = message;
    errorEl.style.display = message ? 'block' : 'none';
    if (successEl) successEl.style.display = 'none';
}

function showNotificationSuccess(message) {
    const successEl = document.getElementById('notificationSuccess');
    const errorEl = document.getElementById('notificationError');
    if (!successEl) return;
    const textEl = document.getElementById('notificationSuccessText');
    if (textEl) textEl.textContent = message;
    successEl.style.display = 'block';
    if (errorEl) errorEl.style.display = 'none';
}

function setNotificationSending(sending) {
    const button = document.getElementById('notificationSendBtn');
    if (!button) return;
    button.disabled = sending;
    const label = button.querySelector('.btn-label');
    if (label) label.textContent = sending ? 'Sending…' : 'Send Notification';
    button.classList.toggle('btn-loading', sending);
    if (sending) button.setAttribute('aria-busy', 'true');
    else button.removeAttribute('aria-busy');
}

async function sendNotification() {
    if (!auth || !auth.currentUser) {
        showNotificationError('You are not signed in. Sign in as an admin before sending notifications.');
        return { ok: false };
    }

    const title = (document.getElementById('notificationTitle') || {}).value || '';
    const body = (document.getElementById('notificationBody') || {}).value || '';
    const path = (document.getElementById('notificationPath') || {}).value || '';

    // Client-side validation mirrors the Worker (server re-validates too).
    if (!title.trim() || !body.trim()) {
        showNotificationError('Both a notification title and message are required.');
        return { ok: false };
    }
    if (title.trim().length > 120 || body.trim().length > 300) {
        showNotificationError('Title must be ≤120 characters and message ≤300 characters.');
        return { ok: false };
    }
    if (path.trim() && !/^\/[A-Za-z0-9\-._~%/?=&+#:]*$/.test(path.trim())) {
        showNotificationError('Optional URL must start with "/" and contain only URL-safe characters.');
        return { ok: false };
    }

    setNotificationSending(true);
    showNotificationError('');

    try {
        const idToken = await auth.currentUser.getIdToken(true);
        const response = await fetch(API_BASE_URL + '/notify', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + idToken
            },
            body: JSON.stringify({
                title: title.trim(),
                body: body.trim(),
                path: path.trim() || undefined
            })
        });

        let data = null;
        try { data = await response.json(); } catch (e) { /* non-JSON */ }

        if (response.ok) {
            showNotificationSuccess(
                'Notification sent — FCM accepted it for all subscribed Android devices.'
                + (data && data.messageId ? ' (' + data.messageId + ')' : '')
            );
            return { ok: true, data: data };
        }
        if (response.status === 429) {
            showNotificationError(
                (data && data.error) || 'Please wait a moment — a notification was just sent.'
            );
        } else if (response.status === 401) {
            showNotificationError('Unauthorized: this account does not have the admin claim required to send notifications.');
        } else if (response.status === 400) {
            showNotificationError((data && data.error) || 'The notification was rejected: check title, message and URL.');
        } else {
            showNotificationError((data && data.error) || 'Notification service error (HTTP ' + response.status + '). Nothing was sent.');
        }
        return { ok: false, status: response.status, data: data };
    } catch (error) {
        showNotificationError('Could not reach the notification service: ' + escapeNotificationText(error.message));
        return { ok: false };
    } finally {
        setNotificationSending(false);
    }
}

window.showAdminView = showAdminView;
window.toggleAdminSidebar = toggleAdminSidebar;
window.closeAdminSidebar = closeAdminSidebar;
window.loadDashboardOverview = loadDashboardOverview;
window.loadDashboardCount = loadDashboardCount;
window.loadRewards = loadRewards;
window.renderSettings = renderSettings;
window.runCacheInvalidation = runCacheInvalidation;
window.renderNotificationsView = renderNotificationsView;
window.renderNotificationsPreview = renderNotificationsPreview;
window.sendNotification = sendNotification;

// Bind the Notifications workspace. Bound at parse time (admin.js is
// deferred, so the DOM is ready) so it also works under the jsdom test
// harness, where a DOMContentLoaded listener may have already fired.
(function initNotificationsWorkspace() {
    const form = document.getElementById('notificationForm');
    if (form && !form.dataset.notificationsBound) {
        form.dataset.notificationsBound = '1';
        form.addEventListener('submit', function (event) {
            event.preventDefault();
            sendNotification();
        });
        ['notificationTitle', 'notificationBody', 'notificationPath'].forEach(function (id) {
            const input = document.getElementById(id);
            if (input) input.addEventListener('input', renderNotificationsPreview);
        });
    }
    const settingsLogout = document.getElementById('settingsLogoutBtn');
    if (settingsLogout && !settingsLogout.dataset.notificationsBound) {
        settingsLogout.dataset.notificationsBound = '1';
        settingsLogout.addEventListener('click', function () { auth.signOut(); });
    }
})();

document.addEventListener('DOMContentLoaded', function () {
    const settingsLogout = document.getElementById('settingsLogoutBtn');
    if (settingsLogout && !settingsLogout.dataset.notificationsBound) {
        settingsLogout.dataset.notificationsBound = '1';
        settingsLogout.addEventListener('click', function () { auth.signOut(); });
    }

    window.addEventListener('hashchange', function () {
        const name = window.location.hash.replace('#', '');
        if (name && name !== currentAdminView) showAdminView(name, { skipHash: true });
    });
});

// Type choices are populated from the same contract bundled by the Worker.
function updateDocumentTypeFields(prefix) {
    const isPyq = document.getElementById(prefix + 'DocumentType').value === 'pyq';
    for (const field of ['Course', 'Semester', 'Subject', 'Session', 'Branch']) {
        const input = document.getElementById(prefix + field);
        // Edits allow optional relevant metadata for every type, preserving
        // older incomplete PYQs. Creation hides fields for non-PYQ documents.
        input.parentElement.style.display = prefix === 'edit' || isPyq ? '' : 'none';
        input.required = prefix === 'pyq' && isPyq && field !== 'Branch';
    }
    if (prefix === 'pyq') {
        for (const field of ['Title', 'Description']) {
            document.getElementById(prefix + field).parentElement.hidden = isPyq;
        }
        document.getElementById('pyqTitle').required = !isPyq;
    }
}
document.addEventListener('DOMContentLoaded', function () {
    for (const prefix of ['pyq', 'edit']) {
        const select = document.getElementById(prefix + 'DocumentType');
        select.innerHTML = DSMNRUDocumentTypes.values.map(type =>
            `<option value="${type}">${DSMNRUDocumentTypes.label(type)}</option>`).join('');
        select.addEventListener('change', () => updateDocumentTypeFields(prefix));
        updateDocumentTypeFields(prefix);
    }
});
