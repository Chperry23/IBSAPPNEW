const express = require('express');
const router = express.Router();
const db = require('../config/database');
const requireAuth = require('../middleware/auth');
const { v4: uuidv4 } = require('uuid');

const ACTIVE_NOTES_SQL = 'SELECT * FROM session_pm_notes WHERE session_id = ? AND (deleted IS NULL OR deleted = 0) ORDER BY updated_at DESC LIMIT 1';

function taskList(value) {
  if (Array.isArray(value)) return value;
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function notesAreBlank(common_tasks, additional_work_notes, troubleshooting_notes, recommendations_notes) {
  return taskList(common_tasks).length === 0
    && !String(additional_work_notes || '').trim()
    && !String(troubleshooting_notes || '').trim()
    && !String(recommendations_notes || '').trim();
}

function rowHasContent(row) {
  if (!row) return false;
  return !notesAreBlank(row.common_tasks, row.additional_work_notes, row.troubleshooting_notes, row.recommendations_notes);
}

function withParsedTasks(row) {
  if (!row) return row;
  return { ...row, common_tasks: taskList(row.common_tasks) };
}

// Get PM notes for a session
router.get('/:sessionId/pm-notes', requireAuth, async (req, res) => {
  const { sessionId } = req.params;
  
  try {
    const pmNotes = await db.prepare(ACTIVE_NOTES_SQL).get([sessionId]);
    
    if (!pmNotes) {
      return res.status(404).json({ error: 'PM Notes not found' });
    }
    
    res.json(withParsedTasks(pmNotes));
  } catch (error) {
    console.error('Get PM notes error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Save PM notes for a session
router.post('/:sessionId/pm-notes', requireAuth, async (req, res) => {
  const { sessionId } = req.params;
  const { common_tasks, additional_work_notes, troubleshooting_notes, recommendations_notes } = req.body;
  
  try {
    // Generate UUID for sync
    const uuid = uuidv4();
    const now = new Date().toISOString();
    
    // Convert common_tasks array to JSON string
    const commonTasksJson = JSON.stringify(common_tasks || []);
    
    // Check if PM notes already exist for this session
    const existingNotes = await db.prepare(ACTIVE_NOTES_SQL).get([sessionId]);

    // A save that fires before the form has loaded sends an empty checklist and
    // empty text. Keep the stored notes instead of erasing them.
    if (existingNotes && rowHasContent(existingNotes) && notesAreBlank(common_tasks, additional_work_notes, troubleshooting_notes, recommendations_notes) && !req.body.loaded) {
      return res.json({ success: true, pmNotes: withParsedTasks(existingNotes), kept: true });
    }
    
    let pmNotes;
    
    if (existingNotes) {
      // Update existing notes
      await db.prepare(
        'UPDATE session_pm_notes SET common_tasks = ?, additional_work_notes = ?, troubleshooting_notes = ?, recommendations_notes = ?, synced = 0, updated_at = ? WHERE id = ?'
      ).run([commonTasksJson, additional_work_notes, troubleshooting_notes, recommendations_notes, now, existingNotes.id]);
      
      pmNotes = withParsedTasks(await db.prepare(ACTIVE_NOTES_SQL).get([sessionId]));
    } else {
      // Create new notes
      await db.prepare(
        'INSERT INTO session_pm_notes (session_id, common_tasks, additional_work_notes, troubleshooting_notes, recommendations_notes, uuid, synced, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)'
      ).run([sessionId, commonTasksJson, additional_work_notes, troubleshooting_notes, recommendations_notes, uuid, now, now]);
      
      pmNotes = withParsedTasks(await db.prepare(ACTIVE_NOTES_SQL).get([sessionId]));
    }
    
    res.json({ success: true, pmNotes });
  } catch (error) {
    console.error('Save PM notes error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

module.exports = router;

