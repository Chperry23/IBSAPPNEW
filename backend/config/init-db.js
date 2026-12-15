const db = require('./database');
const bcrypt = require('bcryptjs');
const { migrateSessionNodeMaintenanceHasIoErrors } = require('./migrate-has-io-errors');
const { backfillTableUuids } = require('../utils/ensure-row-uuid');

// Initialize SQLite database tables (sqlite3 async)
function initializeDatabase() {
  return new Promise((resolve, reject) => {
    db.serialize(() => {
      /**
       * IMPORTANT:
       * This must be defined BEFORE any calls to addColumnIfNotExists().
       * Using a function declaration avoids the "Cannot access before initialization" error.
       */
      function addColumnIfNotExists(tableName, columnName, columnType) {
        db.all(`PRAGMA table_info(${tableName})`, (err, columns) => {
          if (err) {
            console.error(`❌ Error getting table info for ${tableName}:`, err);
            return;
          }
          if (!columns) {
            console.error(`❌ No column info returned for table ${tableName}`);
            return;
          }

          const columnExists = columns.some((col) => col.name === columnName);

          if (!columnExists) {
            db.run(
              `ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnType}`,
              (alterErr) => {
                if (alterErr && !alterErr.message.includes('duplicate column')) {
                  console.error(
                    `❌ Error adding column ${columnName} to ${tableName}:`,
                    alterErr
                  );
                } else {
                  console.log(`✅ Added ${columnName} column to ${tableName}`);
                }
              }
            );
          }
        });
      }

      function dropColumnIfExists(tableName, columnName) {
        db.all(`PRAGMA table_info(${tableName})`, (err, columns) => {
          if (err || !columns) return;
          const columnExists = columns.some((col) => col.name === columnName);
          if (columnExists) {
            db.run(`ALTER TABLE ${tableName} DROP COLUMN ${columnName}`, (dropErr) => {
              if (dropErr) {
                console.error(`❌ Error dropping column ${columnName} from ${tableName}:`, dropErr);
              } else {
                console.log(`✅ Dropped ${columnName} column from ${tableName}`);
              }
            });
          }
        });
      }

      // Users table
      db.run(
        `CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        email TEXT,
        uuid TEXT,
        synced INTEGER DEFAULT 0,
        device_id TEXT,
        deleted INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`,
        (err) => {
          if (err) {
            console.error('❌ Error creating users table:', err);
          } else {
            console.log('✅ Created (or found) users table');
          }
        }
      );

      // Add sync columns to existing users table
      db.run(`ALTER TABLE users ADD COLUMN uuid TEXT`, (err) => {});
      db.run(`ALTER TABLE users ADD COLUMN synced INTEGER DEFAULT 0`, (err) => {});
      db.run(`ALTER TABLE users ADD COLUMN device_id TEXT`, (err) => {});
      db.run(`ALTER TABLE users ADD COLUMN deleted INTEGER DEFAULT 0`, (err) => {});
      db.run(
        `ALTER TABLE users ADD COLUMN updated_at DATETIME DEFAULT CURRENT_TIMESTAMP`,
        (err) => {}
      );

      // Customers table
      db.run(
        `CREATE TABLE IF NOT EXISTS customers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        location TEXT,
        contact_info TEXT,
        alias TEXT,
        uuid TEXT,
        synced INTEGER DEFAULT 0,
        device_id TEXT,
        deleted INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`,
        (err) => {
          if (err) {
            console.error('❌ Error creating customers table:', err);
          } else {
            console.log('✅ Created (or found) customers table');
          }
        }
      );

      // Add sync columns to existing customers table
      db.run(`ALTER TABLE customers ADD COLUMN uuid TEXT`, (err) => {});
      db.run(`ALTER TABLE customers ADD COLUMN synced INTEGER DEFAULT 0`, (err) => {});
      db.run(`ALTER TABLE customers ADD COLUMN device_id TEXT`, (err) => {});
      db.run(`ALTER TABLE customers ADD COLUMN deleted INTEGER DEFAULT 0`, (err) => {});
      db.run(`ALTER TABLE customers ADD COLUMN alias TEXT`, (err) => {});

      // Sessions table
      db.run(`CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        customer_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        session_name TEXT NOT NULL,
        session_type TEXT DEFAULT 'pm',
        status TEXT DEFAULT 'active',
        node_scope TEXT DEFAULT 'all',
        uuid TEXT,
        synced INTEGER DEFAULT 0,
        device_id TEXT,
        deleted INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        completed_at DATETIME,
        FOREIGN KEY (customer_id) REFERENCES customers(id),
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);

      // Add completed_at column if it doesn't exist (for existing databases)
      db.run(`ALTER TABLE sessions ADD COLUMN completed_at DATETIME`, (err) => {
        // Column already exists, ignore error
      });

      // Add uuid column if it doesn't exist (for existing databases)
      db.run(`ALTER TABLE sessions ADD COLUMN uuid TEXT`, (err) => {
        // Column already exists, ignore error
      });

      // Add synced column if it doesn't exist (for existing databases)
      db.run(`ALTER TABLE sessions ADD COLUMN synced INTEGER DEFAULT 0`, (err) => {
        // Column already exists, ignore error
      });

      // Add deleted column if it doesn't exist (for soft delete sync)
      db.run(`ALTER TABLE sessions ADD COLUMN deleted INTEGER DEFAULT 0`, (err) => {
        // Column already exists, ignore error
      });

      // Add device_id column if it doesn't exist
      db.run(`ALTER TABLE sessions ADD COLUMN device_id TEXT`, (err) => {
        // Column already exists, ignore error
      });

      // Add session_type column if it doesn't exist (for existing databases)
      db.run(
        `ALTER TABLE sessions ADD COLUMN session_type TEXT DEFAULT 'pm'`,
        (err) => {
          // Column already exists, ignore error
        }
      );

      // Node scope: 'all' (full registry) or 'selected' (subset via maintenance tombstones)
      db.run(
        `ALTER TABLE sessions ADD COLUMN node_scope TEXT DEFAULT 'all'`,
        (err) => {
          // Column already exists, ignore error
        }
      );

      // PM labor tracking (pause/resume accumulates into active_seconds)
      db.run(`ALTER TABLE sessions ADD COLUMN active_seconds INTEGER DEFAULT 0`, () => {});
      db.run(`ALTER TABLE sessions ADD COLUMN timer_started_at DATETIME`, () => {});
      db.run(`ALTER TABLE sessions ADD COLUMN timer_running INTEGER DEFAULT 0`, () => {});
      db.run(`ALTER TABLE sessions ADD COLUMN crew_count INTEGER DEFAULT 1`, () => {});

      // Cabinets table
      db.run(`CREATE TABLE IF NOT EXISTS cabinets (
        id TEXT PRIMARY KEY,
        pm_session_id TEXT NOT NULL,
        cabinet_name TEXT NOT NULL,
        cabinet_location TEXT,
        status TEXT DEFAULT 'active',
        power_supplies TEXT DEFAULT '[]',
        distribution_blocks TEXT DEFAULT '[]',
        diodes TEXT DEFAULT '[]',
        media_converters TEXT DEFAULT '[]',
        power_injected_baseplates TEXT DEFAULT '[]',
        network_equipment TEXT DEFAULT '[]',
        controllers TEXT DEFAULT '[]',
        inspection_data TEXT DEFAULT '{}',
        uuid TEXT,
        synced INTEGER DEFAULT 0,
        device_id TEXT,
        deleted INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (pm_session_id) REFERENCES sessions(id)
      )`);

      // Add sync columns to cabinets table
      db.run(`ALTER TABLE cabinets ADD COLUMN uuid TEXT`, (err) => {});
      db.run(`ALTER TABLE cabinets ADD COLUMN synced INTEGER DEFAULT 0`, (err) => {});
      db.run(`ALTER TABLE cabinets ADD COLUMN device_id TEXT`, (err) => {});
      db.run(`ALTER TABLE cabinets ADD COLUMN deleted INTEGER DEFAULT 0`, (err) => {});

      // Nodes table for customer equipment inventory
      db.run(`CREATE TABLE IF NOT EXISTS nodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        node_name TEXT NOT NULL,
        node_type TEXT NOT NULL,
        model TEXT,
        description TEXT,
        serial TEXT,
        firmware TEXT,
        version TEXT,
        status TEXT,
        redundant TEXT,
        os_name TEXT,
        os_service_pack TEXT,
        bios_version TEXT,
        oem_type_description TEXT,
        assigned_cabinet_id TEXT,
        assigned_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (customer_id) REFERENCES customers(id),
        FOREIGN KEY (assigned_cabinet_id) REFERENCES cabinets(id),
        UNIQUE(customer_id, node_name)
      )`);

      // Add sync columns to existing nodes table
      db.run(`ALTER TABLE nodes ADD COLUMN uuid TEXT`, (err) => {});
      db.run(`ALTER TABLE nodes ADD COLUMN synced INTEGER DEFAULT 0`, (err) => {});
      db.run(`ALTER TABLE nodes ADD COLUMN device_id TEXT`, (err) => {});
      db.run(`ALTER TABLE nodes ADD COLUMN deleted INTEGER DEFAULT 0`, (err) => {});

      // Session node maintenance tracking table
      db.run(`CREATE TABLE IF NOT EXISTS session_node_maintenance (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        node_id INTEGER NOT NULL,
        dv_checked BOOLEAN DEFAULT FALSE,
        os_checked BOOLEAN DEFAULT FALSE,
        macafee_checked BOOLEAN DEFAULT FALSE,
        free_time TEXT,
        redundancy_checked BOOLEAN DEFAULT FALSE,
        cold_restart_checked BOOLEAN DEFAULT FALSE,
        has_io_errors INTEGER DEFAULT 1,
        hdd_replaced BOOLEAN DEFAULT FALSE,
        performance_type TEXT DEFAULT 'free_time',
        performance_value TEXT,
        hf_updated BOOLEAN DEFAULT FALSE,
        firmware_updated_checked BOOLEAN DEFAULT FALSE,
        notes TEXT,
        dv_reason TEXT,
        os_reason TEXT,
        macafee_reason TEXT,
        hf_reason TEXT,
        firmware_reason TEXT,
        is_custom_node BOOLEAN DEFAULT FALSE,
        completed BOOLEAN DEFAULT FALSE,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (session_id) REFERENCES sessions(id),
        FOREIGN KEY (node_id) REFERENCES nodes(id),
        UNIQUE(session_id, node_id)
      )`);

      // Add missing columns to existing session_node_maintenance tables
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN hdd_replaced BOOLEAN DEFAULT FALSE`,
        (err) => {}
      );
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN performance_type TEXT DEFAULT 'free_time'`,
        (err) => {}
      );
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN performance_value TEXT`,
        (err) => {}
      );
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN hf_updated BOOLEAN DEFAULT FALSE`,
        (err) => {}
      );
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN firmware_updated_checked BOOLEAN DEFAULT FALSE`,
        (err) => {}
      );
      db.run(`ALTER TABLE session_node_maintenance ADD COLUMN notes TEXT`, (err) => {});
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN completed BOOLEAN DEFAULT FALSE`,
        (err) => {}
      );

      // Add sync columns to session_node_maintenance table
      db.run(`ALTER TABLE session_node_maintenance ADD COLUMN uuid TEXT`, (err) => {});
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN synced INTEGER DEFAULT 0`,
        (err) => {}
      );
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN device_id TEXT`,
        (err) => {}
      );
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN deleted INTEGER DEFAULT 0`,
        (err) => {}
      );

      // Add reason fields for unchecked items
      db.run(`ALTER TABLE session_node_maintenance ADD COLUMN dv_reason TEXT`, (err) => {});
      db.run(`ALTER TABLE session_node_maintenance ADD COLUMN os_reason TEXT`, (err) => {});
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN macafee_reason TEXT`,
        (err) => {}
      );
      db.run(`ALTER TABLE session_node_maintenance ADD COLUMN hf_reason TEXT`, (err) => {});
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN firmware_reason TEXT`,
        (err) => {}
      );

      // Add flag for custom nodes
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN is_custom_node BOOLEAN DEFAULT FALSE`,
        (err) => {}
      );

      // Session node tracker table
      db.run(`CREATE TABLE IF NOT EXISTS session_node_tracker (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        node_id INTEGER NOT NULL,
        completed BOOLEAN DEFAULT FALSE,
        notes TEXT,
        uuid TEXT,
        synced INTEGER DEFAULT 0,
        device_id TEXT,
        deleted INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (session_id) REFERENCES sessions(id),
        FOREIGN KEY (node_id) REFERENCES nodes(id),
        UNIQUE(session_id, node_id)
      )`);

      // Add sync columns to session_node_tracker table
      db.run(`ALTER TABLE session_node_tracker ADD COLUMN uuid TEXT`, (err) => {});
      db.run(
        `ALTER TABLE session_node_tracker ADD COLUMN synced INTEGER DEFAULT 0`,
        (err) => {}
      );
      db.run(`ALTER TABLE session_node_tracker ADD COLUMN device_id TEXT`, (err) => {});
      db.run(
        `ALTER TABLE session_node_tracker ADD COLUMN deleted INTEGER DEFAULT 0`,
        (err) => {}
      );

      // Session node snapshots table - stores node data at completion time
      db.run(`CREATE TABLE IF NOT EXISTS session_node_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        original_node_id INTEGER NOT NULL,
        node_name TEXT NOT NULL,
        node_type TEXT NOT NULL,
        model TEXT,
        description TEXT,
        serial TEXT,
        firmware TEXT,
        version TEXT,
        status TEXT,
        redundant TEXT,
        os_name TEXT,
        os_service_pack TEXT,
        bios_version TEXT,
        oem_type_description TEXT,
        assigned_cabinet_location TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (session_id) REFERENCES sessions(id),
        UNIQUE(session_id, original_node_id)
      )`);

      // Session diagnostics table - stores controller diagnostics
      db.run(`CREATE TABLE IF NOT EXISTS session_diagnostics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        controller_name TEXT NOT NULL,
        card_number INTEGER NOT NULL,
        channel_number INTEGER,
        error_type TEXT NOT NULL,
        error_description TEXT,
        notes TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (session_id) REFERENCES sessions(id)
      )`);

      // Add new columns for existing databases
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN free_time TEXT`,
        (err) => {}
      );
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN redundancy_checked BOOLEAN DEFAULT FALSE`,
        (err) => {}
      );
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN cold_restart_checked BOOLEAN DEFAULT FALSE`,
        (err) => {}
      );

      // Add sync columns to session_diagnostics table
      db.run(
        `ALTER TABLE session_diagnostics ADD COLUMN deleted INTEGER DEFAULT 0`,
        (err) => {}
      );
      db.run(
        `ALTER TABLE session_diagnostics ADD COLUMN synced INTEGER DEFAULT 0`,
        (err) => {}
      );

      // Enhanced diagnostics columns for richer IO error data
      addColumnIfNotExists('session_diagnostics', 'bus_type', 'TEXT');
      addColumnIfNotExists('session_diagnostics', 'device_name', 'TEXT');
      addColumnIfNotExists('session_diagnostics', 'device_type', 'TEXT');
      addColumnIfNotExists('session_diagnostics', 'card_type', 'TEXT');
      addColumnIfNotExists('session_diagnostics', 'port_number', 'TEXT');
      addColumnIfNotExists('session_diagnostics', 'ldt', 'TEXT');
      addColumnIfNotExists('session_diagnostics', 'card_display', 'TEXT');

      // Customer custom equipment models (e.g. Switch model names added by user; shared for that customer)
      db.run(`CREATE TABLE IF NOT EXISTS customer_custom_equipment_models (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        equipment_type TEXT NOT NULL,
        model_name TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(customer_id, equipment_type, model_name),
        FOREIGN KEY (customer_id) REFERENCES customers(id)
      )`);

      // Customer metric history: error count, risk score, etc. per PM completion (for trend over time)
      db.run(`CREATE TABLE IF NOT EXISTS customer_metric_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        session_name TEXT,
        recorded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        error_count INTEGER DEFAULT 0,
        risk_score INTEGER DEFAULT 0,
        risk_level TEXT,
        total_components INTEGER DEFAULT 0,
        failed_components INTEGER DEFAULT 0,
        cabinet_count INTEGER DEFAULT 0,
        synced INTEGER DEFAULT 0,
        deleted INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (customer_id) REFERENCES customers(id),
        FOREIGN KEY (session_id) REFERENCES sessions(id)
      )`);
      db.run(`ALTER TABLE customer_metric_history ADD COLUMN deleted INTEGER DEFAULT 0`, (err) => {});
      db.run(`ALTER TABLE customer_metric_history ADD COLUMN domain_scores TEXT`, (err) => {});
      db.run(`ALTER TABLE customer_metric_history ADD COLUMN coverage_completed INTEGER DEFAULT 0`, (err) => {});
      db.run(`ALTER TABLE customer_metric_history ADD COLUMN coverage_total INTEGER DEFAULT 0`, (err) => {});

      // Add new columns for enhanced node maintenance
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN hdd_replaced BOOLEAN DEFAULT FALSE`,
        (err) => {}
      );
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN performance_type TEXT`,
        (err) => {}
      );
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN performance_value INTEGER`,
        (err) => {}
      );
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN hf_updated BOOLEAN DEFAULT FALSE`,
        (err) => {}
      );
      db.run(
        `ALTER TABLE session_node_maintenance ADD COLUMN firmware_updated_checked BOOLEAN DEFAULT FALSE`,
        (err) => {}
      );

      // Cabinet names table (SQLite local; MongoDB sync uses cabinet_locations)
      db.run(`CREATE TABLE IF NOT EXISTS cabinet_names (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        location_name TEXT NOT NULL,
        description TEXT,
        is_collapsed BOOLEAN DEFAULT 0,
        sort_order INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        deleted INTEGER DEFAULT 0,
        FOREIGN KEY (session_id) REFERENCES sessions(id),
        UNIQUE(session_id, location_name)
      )`);
      db.run(`ALTER TABLE cabinet_names ADD COLUMN deleted INTEGER DEFAULT 0`, (err) => {});

      // Cabinet Locations table
      db.run(`CREATE TABLE IF NOT EXISTS cabinet_locations (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        location_name TEXT NOT NULL,
        description TEXT,
        is_collapsed BOOLEAN DEFAULT 0,
        sort_order INTEGER DEFAULT 0,
        uuid TEXT,
        synced INTEGER DEFAULT 0,
        device_id TEXT,
        deleted INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (session_id) REFERENCES sessions(id),
        UNIQUE(session_id, location_name)
      )`);

      // Add sync columns to cabinet_locations table
      db.run(`ALTER TABLE cabinet_locations ADD COLUMN uuid TEXT`, (err) => {});
      db.run(
        `ALTER TABLE cabinet_locations ADD COLUMN synced INTEGER DEFAULT 0`,
        (err) => {}
      );
      db.run(
        `ALTER TABLE cabinet_locations ADD COLUMN device_id TEXT`,
        (err) => {}
      );
      db.run(
        `ALTER TABLE cabinet_locations ADD COLUMN deleted INTEGER DEFAULT 0`,
        (err) => {}
      );

      // Add location_id column to cabinets table (check if exists first)
      db.run(`PRAGMA table_info(cabinets)`, (err, rows) => {
        if (!err) {
          db.all(`PRAGMA table_info(cabinets)`, (err2, columns) => {
            if (!err2) {
              const hasLocationId = columns.some((col) => col.name === 'location_id');
              if (!hasLocationId) {
                console.log('Adding location_id column to cabinets table...');
                db.run(`ALTER TABLE cabinets ADD COLUMN location_id TEXT`, (err3) => {
                  if (err3) {
                    console.log('Column location_id already exists or error:', err3.message);
                  } else {
                    console.log('✅ Added location_id column to cabinets table');
                  }
                });
              }
            }
          });
        }
      });

      // PM Notes table
      db.run(
        `CREATE TABLE IF NOT EXISTS session_pm_notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        common_tasks TEXT,
        additional_work_notes TEXT,
        troubleshooting_notes TEXT,
        recommendations_notes TEXT,
        uuid TEXT,
        synced INTEGER DEFAULT 0,
        deleted INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (session_id) REFERENCES sessions(id),
        UNIQUE(session_id)
      )`,
        (err) => {
          if (err) {
            console.error('❌ Error creating session_pm_notes table:', err);
          } else {
            console.log('✅ Created (or found) session_pm_notes table');
          }
        }
      );

      // Add new columns to existing session_pm_notes table if they don't exist
      db.run(`ALTER TABLE session_pm_notes ADD COLUMN common_tasks TEXT`, (err) => {});
      db.run(
        `ALTER TABLE session_pm_notes ADD COLUMN additional_work_notes TEXT`,
        (err) => {}
      );
      db.run(
        `ALTER TABLE session_pm_notes ADD COLUMN troubleshooting_notes TEXT`,
        (err) => {}
      );
      db.run(
        `ALTER TABLE session_pm_notes ADD COLUMN recommendations_notes TEXT`,
        (err) => {}
      );

      // Add sync columns to session_pm_notes table if they don't exist
      db.run(`ALTER TABLE session_pm_notes ADD COLUMN uuid TEXT`, (err) => {});
      db.run(
        `ALTER TABLE session_pm_notes ADD COLUMN synced INTEGER DEFAULT 0`,
        (err) => {}
      );
      db.run(`ALTER TABLE session_pm_notes ADD COLUMN device_id TEXT`, (err) => {});
      db.run(
        `ALTER TABLE session_pm_notes ADD COLUMN deleted INTEGER DEFAULT 0`,
        (err) => {}
      );

      // I&I Documents table (multiple documents per session)
      db.run(
        `CREATE TABLE IF NOT EXISTS session_ii_documents (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        document_name TEXT NOT NULL,
        deltav_system_id TEXT,
        location TEXT,
        revision_number INTEGER DEFAULT 1,
        performed_by TEXT,
        date_performed DATE,
        status TEXT DEFAULT 'active',
        uuid TEXT,
        synced INTEGER DEFAULT 0,
        deleted INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (session_id) REFERENCES sessions(id)
      )`,
        (err) => {
          if (err) {
            console.error('❌ Error creating session_ii_documents table:', err);
          } else {
            console.log('✅ Created (or found) session_ii_documents table');
          }
        }
      );

      // I&I Equipment Necessary table
      db.run(
        `CREATE TABLE IF NOT EXISTS session_ii_equipment (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT,
        document_id TEXT,
        clamp_on_rms_ammeter BOOLEAN DEFAULT FALSE,
        digit_dvm BOOLEAN DEFAULT FALSE,
        fluke_1630_earth_ground BOOLEAN DEFAULT FALSE,
        fluke_mt8200_micromapper BOOLEAN DEFAULT FALSE,
        notes TEXT,
        uuid TEXT,
        synced INTEGER DEFAULT 0,
        device_id TEXT,
        deleted INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (document_id) REFERENCES session_ii_documents(id),
        UNIQUE(document_id)
      )`,
        (err) => {
          if (err) {
            console.error('❌ Error creating session_ii_equipment table:', err);
          } else {
            console.log('✅ Created (or found) session_ii_equipment table');
          }
        }
      );

      // Add sync columns to existing session_ii_equipment table
      db.run(`ALTER TABLE session_ii_equipment ADD COLUMN session_id TEXT`, (err) => {});
      db.run(`ALTER TABLE session_ii_equipment ADD COLUMN device_id TEXT`, (err) => {});

      // I&I Checklist Items table
      db.run(
        `CREATE TABLE IF NOT EXISTS session_ii_checklist (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT,
        document_id TEXT,
        section_name TEXT NOT NULL,
        item_name TEXT NOT NULL,
        answer TEXT, -- Pass/Fail/N.A.
        comments TEXT,
        performed_by TEXT,
        date_completed DATE,
        enclosure_location TEXT,
        breaker_location TEXT,
        recorded_value TEXT,
        measurement_ohms TEXT,
        measurement_ac_ma TEXT,
        measurement_dc_ma TEXT,
        measurement_voltage TEXT,
        measurement_frequency TEXT,
        uuid TEXT,
        synced INTEGER DEFAULT 0,
        device_id TEXT,
        deleted INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (document_id) REFERENCES session_ii_documents(id)
      )`,
        (err) => {
          if (err) {
            console.error('❌ Error creating session_ii_checklist table:', err);
          } else {
            console.log('✅ Created (or found) session_ii_checklist table');
          }
        }
      );

      // Add sync columns to existing session_ii_checklist table
      db.run(`ALTER TABLE session_ii_checklist ADD COLUMN session_id TEXT`, (err) => {});
      db.run(`ALTER TABLE session_ii_checklist ADD COLUMN device_id TEXT`, (err) => {});

      // I&I Equipment Used table
      db.run(
        `CREATE TABLE IF NOT EXISTS session_ii_equipment_used (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT,
        document_id TEXT,
        manufacturer TEXT,
        type TEXT,
        serial_number TEXT,
        recalibration_date DATE,
        used_in_section TEXT,
        uuid TEXT,
        synced INTEGER DEFAULT 0,
        device_id TEXT,
        deleted INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (document_id) REFERENCES session_ii_documents(id)
      )`,
        (err) => {
          if (err) {
            console.error('❌ Error creating session_ii_equipment_used table:', err);
          } else {
            console.log('✅ Created (or found) session_ii_equipment_used table');
          }
        }
      );

      // Add sync columns to existing session_ii_equipment_used table
      db.run(
        `ALTER TABLE session_ii_equipment_used ADD COLUMN session_id TEXT`,
        (err) => {}
      );
      db.run(
        `ALTER TABLE session_ii_equipment_used ADD COLUMN device_id TEXT`,
        (err) => {}
      );

      // Create sync_metadata table for tracking sync state
      db.run(
        `CREATE TABLE IF NOT EXISTS sync_metadata (
        key TEXT PRIMARY KEY,
        value TEXT,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
        (err) => {
          if (err) {
            console.error('❌ Error creating sync_metadata table:', err);
          } else {
            console.log('✅ Created (or found) sync_metadata table');
          }
        }
      );

      // Change journal for new sync protocol (replaces synced-flag-only tracking)
      db.run(
        `CREATE TABLE IF NOT EXISTS change_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        table_name TEXT NOT NULL,
        row_uuid TEXT NOT NULL,
        operation TEXT NOT NULL DEFAULT 'upsert',
        payload_json TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        synced_at DATETIME
      )`,
        (err) => {
          if (err) {
            console.error('❌ Error creating change_log table:', err);
          } else {
            console.log('✅ Created (or found) change_log table');
          }
        }
      );
      db.run(`CREATE INDEX IF NOT EXISTS idx_change_log_pending ON change_log(synced_at) WHERE synced_at IS NULL`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_change_log_uuid ON change_log(row_uuid)`);

      // ============================================================
      // CRITICAL: Add sync columns to ALL tables (for existing databases)
      // ============================================================
      console.log('🔧 Running database migrations...');

      // Users table
      addColumnIfNotExists('users', 'uuid', 'TEXT');
      addColumnIfNotExists('users', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('users', 'device_id', 'TEXT');
      addColumnIfNotExists('users', 'deleted', 'INTEGER DEFAULT 0');

      // Customers table
      addColumnIfNotExists('customers', 'uuid', 'TEXT');
      addColumnIfNotExists('customers', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('customers', 'device_id', 'TEXT');
      addColumnIfNotExists('customers', 'deleted', 'INTEGER DEFAULT 0');
      // Customer detail fields (used by Edit Customer form)
      addColumnIfNotExists('customers', 'contact_person', 'TEXT');
      addColumnIfNotExists('customers', 'email', 'TEXT');
      addColumnIfNotExists('customers', 'phone', 'TEXT');
      addColumnIfNotExists('customers', 'address', 'TEXT');
      addColumnIfNotExists('customers', 'system_username', 'TEXT');
      addColumnIfNotExists('customers', 'system_password', 'TEXT');
      // System Registry UserInfo fields (auto-populated from XML import)
      addColumnIfNotExists('customers', 'company_name', 'TEXT');
      addColumnIfNotExists('customers', 'street_address', 'TEXT');
      addColumnIfNotExists('customers', 'city', 'TEXT');
      addColumnIfNotExists('customers', 'state', 'TEXT');
      addColumnIfNotExists('customers', 'zip', 'TEXT');
      addColumnIfNotExists('customers', 'country', 'TEXT');
      addColumnIfNotExists('customers', 'dongle_id', 'TEXT');
      addColumnIfNotExists('customers', 'registry_version', 'INTEGER DEFAULT 0');

      // Sessions table
      addColumnIfNotExists('sessions', 'uuid', 'TEXT');
      addColumnIfNotExists('sessions', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('sessions', 'device_id', 'TEXT');
      addColumnIfNotExists('sessions', 'deleted', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('sessions', 'completed_at', 'DATETIME');
      addColumnIfNotExists('sessions', 'session_type', "TEXT DEFAULT 'pm'");
      addColumnIfNotExists('sessions', 'node_scope', "TEXT DEFAULT 'all'");
      addColumnIfNotExists('sessions', 'active_seconds', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('sessions', 'timer_started_at', 'DATETIME');
      addColumnIfNotExists('sessions', 'timer_running', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('sessions', 'crew_count', 'INTEGER DEFAULT 1');
      addColumnIfNotExists('sessions', 'scheduled_date', 'TEXT');
      // Customer sign-off captured when a PM is completed (printed on the report).
      addColumnIfNotExists('sessions', 'customer_signoff_name', 'TEXT');
      addColumnIfNotExists('sessions', 'customer_signoff_title', 'TEXT');
      addColumnIfNotExists('sessions', 'customer_signature', 'TEXT');
      addColumnIfNotExists('sessions', 'customer_signed_at', 'DATETIME');
      // JSON array of technician names printed as "Prepared by" on the report.
      addColumnIfNotExists('sessions', 'prepared_by', 'TEXT');
      // Last successful system registry import (shown when starting a new PM).
      addColumnIfNotExists('customers', 'registry_imported_at', 'DATETIME');

      // Cabinet photos stay on this tablet (not synced); they print in the PM report.
      db.run(`CREATE TABLE IF NOT EXISTS cabinet_photos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cabinet_id TEXT NOT NULL,
        caption TEXT,
        mime_type TEXT DEFAULT 'image/jpeg',
        data TEXT NOT NULL,
        deleted INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_cabinet_photos_cabinet ON cabinet_photos(cabinet_id)`);

      // Cabinets table
      addColumnIfNotExists('cabinets', 'uuid', 'TEXT');
      addColumnIfNotExists('cabinets', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('cabinets', 'device_id', 'TEXT');
      addColumnIfNotExists('cabinets', 'deleted', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('cabinets', 'media_converters', "TEXT DEFAULT '[]'");
      addColumnIfNotExists('cabinets', 'power_injected_baseplates', "TEXT DEFAULT '[]'");
      dropColumnIfExists('cabinets', 'cabinet_date');

      // Nodes table
      addColumnIfNotExists('nodes', 'uuid', 'TEXT');
      addColumnIfNotExists('nodes', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('nodes', 'device_id', 'TEXT');
      addColumnIfNotExists('nodes', 'deleted', 'INTEGER DEFAULT 0');

      // Session node maintenance table
      addColumnIfNotExists('session_node_maintenance', 'uuid', 'TEXT');
      addColumnIfNotExists('session_node_maintenance', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('session_node_maintenance', 'device_id', 'TEXT');
      addColumnIfNotExists('session_node_maintenance', 'deleted', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('session_node_maintenance', 'node_name', 'TEXT');
      addColumnIfNotExists('session_node_maintenance', 'node_type', 'TEXT');

      // Session node tracker table
      addColumnIfNotExists('session_node_tracker', 'uuid', 'TEXT');
      addColumnIfNotExists('session_node_tracker', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('session_node_tracker', 'device_id', 'TEXT');
      addColumnIfNotExists('session_node_tracker', 'deleted', 'INTEGER DEFAULT 0');

      // Session node snapshots - add assigned_cabinet_name column (missing from original CREATE)
      addColumnIfNotExists('session_node_snapshots', 'assigned_cabinet_name', 'TEXT');

      // Cabinet locations table
      addColumnIfNotExists('cabinet_locations', 'uuid', 'TEXT');
      addColumnIfNotExists('cabinet_locations', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('cabinet_locations', 'device_id', 'TEXT');
      addColumnIfNotExists('cabinet_locations', 'deleted', 'INTEGER DEFAULT 0');

      // Session PM notes table
      addColumnIfNotExists('session_pm_notes', 'uuid', 'TEXT');
      addColumnIfNotExists('session_pm_notes', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('session_pm_notes', 'device_id', 'TEXT');
      addColumnIfNotExists('session_pm_notes', 'deleted', 'INTEGER DEFAULT 0');

      // Session II documents table
      addColumnIfNotExists('session_ii_documents', 'uuid', 'TEXT');
      addColumnIfNotExists('session_ii_documents', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('session_ii_documents', 'device_id', 'TEXT');
      addColumnIfNotExists('session_ii_documents', 'deleted', 'INTEGER DEFAULT 0');

      // Session II equipment table
      addColumnIfNotExists('session_ii_equipment', 'uuid', 'TEXT');
      addColumnIfNotExists('session_ii_equipment', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('session_ii_equipment', 'device_id', 'TEXT');
      addColumnIfNotExists('session_ii_equipment', 'deleted', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('session_ii_equipment', 'document_id', 'TEXT');

      // Session II checklist table
      addColumnIfNotExists('session_ii_checklist', 'uuid', 'TEXT');
      addColumnIfNotExists('session_ii_checklist', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('session_ii_checklist', 'device_id', 'TEXT');
      addColumnIfNotExists('session_ii_checklist', 'deleted', 'INTEGER DEFAULT 0');

      // Session II equipment used table
      addColumnIfNotExists('session_ii_equipment_used', 'uuid', 'TEXT');
      addColumnIfNotExists('session_ii_equipment_used', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('session_ii_equipment_used', 'device_id', 'TEXT');
      addColumnIfNotExists('session_ii_equipment_used', 'deleted', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('session_ii_equipment_used', 'document_id', 'TEXT');

      // Session diagnostics (I/O errors) - sync columns
      addColumnIfNotExists('session_diagnostics', 'uuid', 'TEXT');
      addColumnIfNotExists('session_diagnostics', 'device_id', 'TEXT');

      // Add new measurement columns to existing session_ii_checklist table
      addColumnIfNotExists('session_ii_checklist', 'measurement_ohms', 'TEXT');
      addColumnIfNotExists('session_ii_checklist', 'measurement_ac_ma', 'TEXT');
      addColumnIfNotExists('session_ii_checklist', 'measurement_dc_ma', 'TEXT');
      addColumnIfNotExists('session_ii_checklist', 'measurement_voltage', 'TEXT');
      addColumnIfNotExists('session_ii_checklist', 'measurement_frequency', 'TEXT');

      // Add I&I header fields to sessions table
      addColumnIfNotExists('sessions', 'deltav_system_id', 'TEXT');
      addColumnIfNotExists('sessions', 'ii_location', 'TEXT');
      addColumnIfNotExists('sessions', 'ii_performed_by', 'TEXT');
      addColumnIfNotExists('sessions', 'ii_date_performed', 'DATE');
      addColumnIfNotExists('sessions', 'ii_customer_name', 'TEXT');
      addColumnIfNotExists('sessions', 'ii_prepared_for', 'TEXT');
      addColumnIfNotExists('sessions', 'ii_initials', 'TEXT');

      // Migrate cabinet_location to cabinet_name
      db.all(`PRAGMA table_info(cabinets)`, (err, columns) => {
        if (!err && columns) {
          const hasCabinetLocation = columns.some((col) => col.name === 'cabinet_location');
          const hasCabinetName = columns.some((col) => col.name === 'cabinet_name');

          if (hasCabinetLocation && !hasCabinetName) {
            console.log('🔄 Migrating cabinet_location to cabinet_name...');
            // Add new column
            db.run(`ALTER TABLE cabinets ADD COLUMN cabinet_name TEXT`, (err2) => {
              if (!err2) {
                // Copy data from old column to new
                db.run(
                  `UPDATE cabinets SET cabinet_name = cabinet_location WHERE cabinet_name IS NULL`,
                  (err3) => {
                    if (!err3) {
                      console.log('✅ Successfully migrated cabinet_location to cabinet_name');
                    } else {
                      console.error('Error copying cabinet_location data:', err3);
                    }
                  }
                );
              } else if (!err2.message.includes('duplicate column name')) {
                console.error('Error adding cabinet_name column:', err2);
              }
            });
          } else if (!hasCabinetLocation && hasCabinetName) {
            console.log('✓ Cabinet table already using cabinet_name column');
          } else if (hasCabinetLocation && hasCabinetName) {
            // Both columns exist, ensure data is synced
            db.run(
              `UPDATE cabinets SET cabinet_name = cabinet_location WHERE cabinet_name IS NULL OR cabinet_name = ''`,
              () => {
                console.log('✓ Synced cabinet_location to cabinet_name');
              }
            );
          }
        }
      });

      // Add cabinet_type column for cabinet/rack differentiation
      addColumnIfNotExists('cabinets', 'cabinet_type', 'TEXT DEFAULT "cabinet"');

      // Add workstations column for racks
      addColumnIfNotExists('cabinets', 'workstations', 'TEXT DEFAULT "[]"');

      // Add rack equipment flags and comments
      addColumnIfNotExists('cabinets', 'rack_has_ups', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('cabinets', 'rack_has_hmi', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('cabinets', 'rack_has_kvm', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('cabinets', 'rack_has_monitor', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('cabinets', 'comments', 'TEXT');

      // System Registry Tables (from XML import)
      // Workstation table
      db.run(
        `CREATE TABLE IF NOT EXISTS sys_workstations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        model TEXT,
        type TEXT,
        redundant TEXT,
        software_revision TEXT,
        dv_hotfixes TEXT,
        os_name TEXT,
        ms_office_installed TEXT,
        terminal_server TEXT,
        domain_controller TEXT,
        iddc TEXT,
        dell_service_tag_number TEXT,
        computer_model TEXT,
        bios_version TEXT,
        memory TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (customer_id) REFERENCES customers(id),
        UNIQUE(customer_id, name)
      )`,
        (err) => {
          if (err) console.error('❌ Error creating sys_workstations table:', err);
          else console.log('✅ Created (or found) sys_workstations table');
        }
      );
      addColumnIfNotExists('sys_workstations', 'assigned_cabinet_id', 'TEXT');
      addColumnIfNotExists('sys_workstations', 'assigned_at', 'DATETIME');
      addColumnIfNotExists('sys_workstations', 'uuid', 'TEXT');
      addColumnIfNotExists('sys_workstations', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('sys_workstations', 'device_id', 'TEXT');
      addColumnIfNotExists('sys_workstations', 'deleted', 'INTEGER DEFAULT 0');
      // Cached Dell warranty (filled on Refresh; page load reads local only)
      addColumnIfNotExists('sys_workstations', 'warranty_ends', 'TEXT');
      addColumnIfNotExists('sys_workstations', 'warranty_in_coverage', 'INTEGER');
      addColumnIfNotExists('sys_workstations', 'warranty_product', 'TEXT');
      addColumnIfNotExists('sys_workstations', 'warranty_service_level', 'TEXT');
      addColumnIfNotExists('sys_workstations', 'warranty_ship_date', 'TEXT');
      addColumnIfNotExists('sys_workstations', 'warranty_invalid', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('sys_workstations', 'warranty_checked_at', 'DATETIME');

      // SmartSwitch table
      db.run(
        `CREATE TABLE IF NOT EXISTS sys_smart_switches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        model TEXT,
        software_revision TEXT,
        hardware_revision TEXT,
        serial_number TEXT,
        uuid TEXT,
        synced INTEGER DEFAULT 0,
        device_id TEXT,
        deleted INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (customer_id) REFERENCES customers(id),
        UNIQUE(customer_id, name)
      )`,
        (err) => {
          if (err) console.error('❌ Error creating sys_smart_switches table:', err);
          else console.log('✅ Created (or found) sys_smart_switches table');
        }
      );
      addColumnIfNotExists('sys_smart_switches', 'uuid', 'TEXT');
      addColumnIfNotExists('sys_smart_switches', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('sys_smart_switches', 'device_id', 'TEXT');
      addColumnIfNotExists('sys_smart_switches', 'deleted', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('sys_smart_switches', 'assigned_cabinet_id', 'TEXT');
      addColumnIfNotExists('sys_smart_switches', 'assigned_at', 'DATETIME');

      // IODevice table
      db.run(
        `CREATE TABLE IF NOT EXISTS sys_io_devices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        bus_type TEXT,
        device_type TEXT,
        node TEXT,
        card TEXT,
        device_name TEXT,
        channel TEXT,
        uuid TEXT,
        synced INTEGER DEFAULT 0,
        device_id TEXT,
        deleted INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (customer_id) REFERENCES customers(id)
      )`,
        (err) => {
          if (err) console.error('❌ Error creating sys_io_devices table:', err);
          else console.log('✅ Created (or found) sys_io_devices table');
        }
      );
      addColumnIfNotExists('sys_io_devices', 'uuid', 'TEXT');
      addColumnIfNotExists('sys_io_devices', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('sys_io_devices', 'device_id', 'TEXT');
      addColumnIfNotExists('sys_io_devices', 'deleted', 'INTEGER DEFAULT 0');

      // Controller table
      db.run(
        `CREATE TABLE IF NOT EXISTS sys_controllers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        model TEXT,
        software_revision TEXT,
        hardware_revision TEXT,
        serial_number TEXT,
        controller_free_memory TEXT,
        redundant TEXT,
        partner_model TEXT,
        partner_software_revision TEXT,
        partner_hardware_revision TEXT,
        partner_serial_number TEXT,
        uuid TEXT,
        synced INTEGER DEFAULT 0,
        device_id TEXT,
        deleted INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (customer_id) REFERENCES customers(id),
        UNIQUE(customer_id, name)
      )`,
        (err) => {
          if (err) console.error('❌ Error creating sys_controllers table:', err);
          else console.log('✅ Created (or found) sys_controllers table');
        }
      );
      addColumnIfNotExists('sys_controllers', 'uuid', 'TEXT');
      addColumnIfNotExists('sys_controllers', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('sys_controllers', 'device_id', 'TEXT');
      addColumnIfNotExists('sys_controllers', 'deleted', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('sys_controllers', 'assigned_cabinet_id', 'TEXT');
      addColumnIfNotExists('sys_controllers', 'assigned_at', 'DATETIME');

      // CharmsIOCard table
      db.run(
        `CREATE TABLE IF NOT EXISTS sys_charms_io_cards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        model TEXT,
        software_revision TEXT,
        hardware_revision TEXT,
        serial_number TEXT,
        redundant TEXT,
        partner_model TEXT,
        partner_software_revision TEXT,
        partner_hardware_revision TEXT,
        partner_serial_number TEXT,
        uuid TEXT,
        synced INTEGER DEFAULT 0,
        device_id TEXT,
        deleted INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (customer_id) REFERENCES customers(id),
        UNIQUE(customer_id, name)
      )`,
        (err) => {
          if (err) console.error('❌ Error creating sys_charms_io_cards table:', err);
          else console.log('✅ Created (or found) sys_charms_io_cards table');
        }
      );
      addColumnIfNotExists('sys_charms_io_cards', 'uuid', 'TEXT');
      addColumnIfNotExists('sys_charms_io_cards', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('sys_charms_io_cards', 'device_id', 'TEXT');
      addColumnIfNotExists('sys_charms_io_cards', 'deleted', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('sys_charms_io_cards', 'assigned_cabinet_id', 'TEXT');
      addColumnIfNotExists('sys_charms_io_cards', 'assigned_at', 'DATETIME');

      // Charm table
      db.run(
        `CREATE TABLE IF NOT EXISTS sys_charms (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        charms_io_card_name TEXT,
        name TEXT NOT NULL,
        model TEXT,
        software_revision TEXT,
        hardware_revision TEXT,
        serial_number TEXT,
        uuid TEXT,
        synced INTEGER DEFAULT 0,
        device_id TEXT,
        deleted INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (customer_id) REFERENCES customers(id)
      )`,
        (err) => {
          if (err) console.error('❌ Error creating sys_charms table:', err);
          else console.log('✅ Created (or found) sys_charms table');
        }
      );
      addColumnIfNotExists('sys_charms', 'charms_io_card_name', 'TEXT');
      addColumnIfNotExists('sys_charms', 'uuid', 'TEXT');
      addColumnIfNotExists('sys_charms', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('sys_charms', 'device_id', 'TEXT');
      addColumnIfNotExists('sys_charms', 'deleted', 'INTEGER DEFAULT 0');

      // AMSSystem table
      db.run(
        `CREATE TABLE IF NOT EXISTS sys_ams_systems (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        software_revision TEXT,
        uuid TEXT,
        synced INTEGER DEFAULT 0,
        device_id TEXT,
        deleted INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (customer_id) REFERENCES customers(id),
        UNIQUE(customer_id)
      )`,
        (err) => {
          if (err) console.error('❌ Error creating sys_ams_systems table:', err);
          else console.log('✅ Created (or found) sys_ams_systems table');
        }
      );
      addColumnIfNotExists('sys_ams_systems', 'uuid', 'TEXT');
      addColumnIfNotExists('sys_ams_systems', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('sys_ams_systems', 'device_id', 'TEXT');
      addColumnIfNotExists('sys_ams_systems', 'deleted', 'INTEGER DEFAULT 0');

      // System Registry: Card table (IO cards with channel counts)
      db.run(
        `CREATE TABLE IF NOT EXISTS sys_cards (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          customer_id INTEGER NOT NULL,
          name TEXT NOT NULL,
          model TEXT,
          software_revision TEXT,
          hardware_revision TEXT,
          serial_number TEXT,
          redundant TEXT,
          partner_model TEXT,
          partner_software_revision TEXT,
          partner_hardware_revision TEXT,
          partner_serial_number TEXT,
          channel_count INTEGER,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (customer_id) REFERENCES customers(id)
        )`,
        (err) => {
          if (err) console.error('❌ Error creating sys_cards table:', err);
          else console.log('✅ Created (or found) sys_cards table');
        }
      );

      // Customer site notes
      db.run(
        `CREATE TABLE IF NOT EXISTS customer_notes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          customer_id INTEGER NOT NULL,
          note TEXT NOT NULL,
          created_by TEXT,
          uuid TEXT,
          synced INTEGER DEFAULT 0,
          device_id TEXT,
          deleted INTEGER DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (customer_id) REFERENCES customers(id)
        )`,
        (err) => {
          if (err) console.error('❌ Error creating customer_notes table:', err);
          else console.log('✅ Created (or found) customer_notes table');
        }
      );
      addColumnIfNotExists('customer_notes', 'created_by', 'TEXT');
      addColumnIfNotExists('customer_metric_history', 'uuid', 'TEXT');
      addColumnIfNotExists('customer_metric_history', 'device_id', 'TEXT');
      addColumnIfNotExists('customer_metric_history', 'updated_at', 'DATETIME');

      addColumnIfNotExists('customer_notes', 'uuid', 'TEXT');
      addColumnIfNotExists('customer_notes', 'synced', 'INTEGER DEFAULT 0');
      addColumnIfNotExists('customer_notes', 'device_id', 'TEXT');
      addColumnIfNotExists('customer_notes', 'deleted', 'INTEGER DEFAULT 0');
      // source: 'app' (default) or 'sharepoint'
      addColumnIfNotExists('customer_notes', 'source', 'TEXT DEFAULT \'app\'');
      // sp_item_id: SharePoint list item ID for update/dedup
      addColumnIfNotExists('customer_notes', 'sp_item_id', 'INTEGER');

      // FHX / DeltaV extracts (Cabinet PM bundle import — path A)
      addColumnIfNotExists('sys_io_devices', 'fhx_description', 'TEXT');
      addColumnIfNotExists('sys_io_devices', 'fhx_enabled', 'TEXT');
      addColumnIfNotExists('sys_charms', 'fhx_dst', 'TEXT');
      addColumnIfNotExists('sys_charms', 'fhx_slot', 'TEXT');
      addColumnIfNotExists('sys_charms', 'fhx_channel', 'TEXT');
      addColumnIfNotExists('sys_charms', 'fhx_charm_definition', 'TEXT');
      addColumnIfNotExists('sys_charms', 'fhx_io_subsystem', 'TEXT');
      addColumnIfNotExists('sys_charms', 'fhx_charm_description', 'TEXT');
      addColumnIfNotExists('sys_charms', 'fhx_controller_assignment', 'TEXT');
      addColumnIfNotExists('sys_charms', 'fhx_redundant', 'TEXT');
      addColumnIfNotExists('sys_charms', 'fhx_channel_definition', 'TEXT');
      addColumnIfNotExists('sys_charms', 'fhx_channel_description', 'TEXT');
      addColumnIfNotExists('sys_charms', 'fhx_enabled', 'TEXT');

      const dvFhxStatements = [
        `CREATE TABLE IF NOT EXISTS dv_modules (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          customer_id INTEGER NOT NULL,
          module TEXT,
          area TEXT,
          description TEXT,
          assigned_controller TEXT,
          primary_control_display TEXT,
          faceplace_display TEXT,
          detail TEXT,
          type TEXT,
          module_type TEXT,
          imported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (customer_id) REFERENCES customers(id)
        )`,
        `CREATE TABLE IF NOT EXISTS dv_pid_modules (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          customer_id INTEGER NOT NULL,
          tag_name TEXT,
          module_name TEXT,
          description TEXT,
          area TEXT,
          control_mode TEXT,
          proportional_gain TEXT,
          integral_time TEXT,
          derivative_time TEXT,
          set_point TEXT,
          output_high TEXT,
          output_low TEXT,
          eng_units TEXT,
          imported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (customer_id) REFERENCES customers(id)
        )`,
        `CREATE TABLE IF NOT EXISTS dv_ai_modules (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          customer_id INTEGER NOT NULL,
          tag_name TEXT,
          module_name TEXT,
          description TEXT,
          area TEXT,
          eng_units TEXT,
          range_high TEXT,
          range_low TEXT,
          alarm_high_high TEXT,
          alarm_high TEXT,
          alarm_low TEXT,
          alarm_low_low TEXT,
          deadband TEXT,
          filter_type TEXT,
          filter_time_constant TEXT,
          imported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (customer_id) REFERENCES customers(id)
        )`,
        `CREATE TABLE IF NOT EXISTS dv_ao_modules (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          customer_id INTEGER NOT NULL,
          tag_name TEXT,
          module_name TEXT,
          description TEXT,
          area TEXT,
          eng_units TEXT,
          range_high TEXT,
          range_low TEXT,
          alarm_high_high TEXT,
          alarm_high TEXT,
          alarm_low TEXT,
          alarm_low_low TEXT,
          deadband TEXT,
          filter_type TEXT,
          filter_time_constant TEXT,
          imported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (customer_id) REFERENCES customers(id)
        )`,
        `CREATE TABLE IF NOT EXISTS dv_di_modules (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          customer_id INTEGER NOT NULL,
          tag_name TEXT,
          module_name TEXT,
          description TEXT,
          area TEXT,
          state0_text TEXT,
          state1_text TEXT,
          alarm_on_state TEXT,
          alarm_priority TEXT,
          imported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (customer_id) REFERENCES customers(id)
        )`,
        `CREATE TABLE IF NOT EXISTS dv_do_modules (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          customer_id INTEGER NOT NULL,
          tag_name TEXT,
          module_name TEXT,
          description TEXT,
          area TEXT,
          state0_text TEXT,
          state1_text TEXT,
          alarm_on_state TEXT,
          alarm_priority TEXT,
          imported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (customer_id) REFERENCES customers(id)
        )`,
        `CREATE TABLE IF NOT EXISTS dv_fhx_import_meta (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          customer_id INTEGER NOT NULL,
          imported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          bundle_schema TEXT,
          workbook_path_note TEXT,
          simple_io_rows INTEGER,
          charms_rows INTEGER,
          modules_rows INTEGER,
          pid_rows INTEGER,
          ai_rows INTEGER,
          ao_rows INTEGER,
          di_rows INTEGER,
          do_rows INTEGER,
          FOREIGN KEY (customer_id) REFERENCES customers(id)
        )`,
      ];
      dvFhxStatements.forEach((sql) => {
        db.run(sql, (err) => {
          if (err) console.error('❌ Error creating DV/FHX table:', err.message);
        });
      });

      // Fix NULL ids in sys_charms_io_cards and sys_charms.
      // The TEXT column migration (for MongoDB ObjectId support) removed AUTOINCREMENT,
      // so records inserted after that migration got id = NULL. Fix by assigning the
      // SQLite ROWID (always unique, matches original integer for pre-migration rows).
      db.run(
        `UPDATE sys_charms_io_cards SET id = CAST(rowid AS TEXT) WHERE id IS NULL`,
        function(err) {
          if (!err && this.changes > 0)
            console.log(`🔧 Fixed ${this.changes} NULL id(s) in sys_charms_io_cards`);
        }
      );
      db.run(
        `UPDATE sys_charms SET id = CAST(rowid AS TEXT) WHERE id IS NULL`,
        function(err) {
          if (!err && this.changes > 0)
            console.log(`🔧 Fixed ${this.changes} NULL id(s) in sys_charms`);
        }
      );

      // One-time cleanup: remove sys_charms rows where every data field is
      // "Not available" or blank — these are empty hardware slots with no real
      // device installed and only waste space. Imports already skip these, so
      // after it has run once the full-table scan is skipped on later starts.
      db.run(`CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
      db.run(
        `DELETE FROM sys_charms
         WHERE NOT EXISTS (SELECT 1 FROM app_meta WHERE key = 'charm_empty_cleanup_done')
           AND (model      IS NULL OR LOWER(TRIM(model))             IN ('', 'not available'))
           AND (software_revision IS NULL OR LOWER(TRIM(software_revision)) IN ('', 'not available'))
           AND (hardware_revision IS NULL OR LOWER(TRIM(hardware_revision)) IN ('', 'not available'))
           AND (serial_number    IS NULL OR LOWER(TRIM(serial_number))      IN ('', 'not available'))`,
        function(err) {
          if (!err && this.changes > 0) {
            console.log(`🧹 Cleaned up ${this.changes} empty "Not available" sys_charms rows`);
          }
        }
      );
      db.run(`INSERT OR IGNORE INTO app_meta (key, value) VALUES ('charm_empty_cleanup_done', '1')`);

      // customer_id indexes for System Registry overview (GROUP BY / per-customer counts)
      const sysCustomerIdIndexTables = [
        ['sys_workstations', 'idx_sys_workstations_customer_id'],
        ['sys_smart_switches', 'idx_sys_smart_switches_customer_id'],
        ['sys_io_devices', 'idx_sys_io_devices_customer_id'],
        ['sys_controllers', 'idx_sys_controllers_customer_id'],
        ['sys_charms_io_cards', 'idx_sys_charms_io_cards_customer_id'],
        ['sys_charms', 'idx_sys_charms_customer_id'],
        ['sys_ams_systems', 'idx_sys_ams_systems_customer_id'],
      ];
      for (const [table, indexName] of sysCustomerIdIndexTables) {
        const cols = table === 'sys_charms' || table === 'sys_io_devices'
          ? '(customer_id, updated_at)'
          : '(customer_id)';
        db.run(`CREATE INDEX IF NOT EXISTS ${indexName} ON ${table}${cols}`, (err) => {
          if (err) console.error(`❌ Error creating ${indexName}:`, err.message);
        });
      }

      db.run(
        `CREATE TABLE IF NOT EXISTS custom_io_error_types (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          label TEXT NOT NULL,
          description TEXT,
          icon TEXT DEFAULT '⚠️',
          uuid TEXT,
          synced INTEGER DEFAULT 0,
          device_id TEXT,
          deleted INTEGER DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`,
        (err) => {
          if (err) console.error('❌ Error creating custom_io_error_types table:', err);
          else console.log('✅ Created (or found) custom_io_error_types table');
        }
      );

      // Dell SDSR / HDD part dispatch requests (metadata syncs; attachment files stay local)
      db.run(
        `CREATE TABLE IF NOT EXISTS dell_dispatches (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          customer_id INTEGER NOT NULL,
          session_id TEXT,
          node_id INTEGER,
          node_name TEXT,
          service_tag TEXT NOT NULL,
          product_line TEXT,
          part_number TEXT,
          part_description TEXT,
          part_qty INTEGER DEFAULT 1,
          part_ppid TEXT,
          troubleshooting_note TEXT,
          primary_contact_name TEXT,
          primary_contact_phone TEXT,
          primary_contact_email TEXT,
          alternate_contact_name TEXT,
          alternate_contact_phone TEXT,
          ship_address_line1 TEXT,
          ship_address_line2 TEXT,
          ship_city TEXT,
          ship_state TEXT,
          ship_zip TEXT,
          ship_country TEXT,
          ship_timezone TEXT,
          reference_po TEXT,
          request_complete_care INTEGER DEFAULT 0,
          request_return_to_depot INTEGER DEFAULT 0,
          request_onsite_technician INTEGER DEFAULT 0,
          branch_name TEXT,
          dell_customer_name TEXT,
          track TEXT,
          status TEXT DEFAULT 'draft',
          dps_number TEXT,
          work_order TEXT,
          dell_status_raw TEXT,
          dell_last_error TEXT,
          warranty_ends TEXT,
          warranty_in_coverage INTEGER,
          submitted_at DATETIME,
          last_status_at DATETIME,
          created_by TEXT,
          uuid TEXT,
          synced INTEGER DEFAULT 0,
          device_id TEXT,
          deleted INTEGER DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (customer_id) REFERENCES customers(id)
        )`,
        (err) => {
          if (err) console.error('❌ Error creating dell_dispatches table:', err);
          else console.log('✅ Created (or found) dell_dispatches table');
        }
      );
      db.run(`CREATE INDEX IF NOT EXISTS idx_dell_dispatches_customer ON dell_dispatches(customer_id)`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_dell_dispatches_status ON dell_dispatches(status)`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_dell_dispatches_tag ON dell_dispatches(service_tag)`);

      db.run(
        `CREATE TABLE IF NOT EXISTS dell_dispatch_attachments (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          dispatch_id INTEGER NOT NULL,
          filename TEXT NOT NULL,
          mime_type TEXT,
          file_path TEXT NOT NULL,
          description TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (dispatch_id) REFERENCES dell_dispatches(id)
        )`,
        (err) => {
          if (err) console.error('❌ Error creating dell_dispatch_attachments table:', err);
          else console.log('✅ Created (or found) dell_dispatch_attachments table');
        }
      );

      addColumnIfNotExists('dell_dispatches', 'status_history', 'TEXT');

      console.log('✅ Database tables initialized successfully');

      installChangeLogTriggers()
        .then(() => installSyncLookupIndexes())
        .then(() => migrateSessionNodeMaintenanceHasIoErrors())
        .then(() => migrateCabinetNamesIntoLocations())
        .then(() => backfillMissingSyncUuids())
        .then(() => createDefaultUser())
        .then(() => {
          console.log('✅ Database ready for tablet deployment');
          resolve(true);
        })
        .catch(reject);
    });
  });
}

/** Assign UUIDs to legacy rows that were saved before sync columns were wired up */
async function backfillMissingSyncUuids() {
  const { backfillStringIdTableUuids } = require('../utils/ensure-row-uuid');
  const maint = await backfillTableUuids(db, 'session_node_maintenance');
  const diag = await backfillTableUuids(db, 'session_diagnostics');
  const locs = await backfillStringIdTableUuids(db, 'cabinet_locations');
  const sess = await backfillStringIdTableUuids(db, 'sessions');
  const total = maint + diag + locs + sess;
  if (total > 0) {
    console.log(
      `🔑 Backfilled ${total} missing UUID(s) (maintenance: ${maint}, diagnostics: ${diag}, locations: ${locs}, sessions: ${sess})`
    );
  }
}

async function migrateCabinetNamesIntoLocations() {
  const {
    migrateCabinetNamesIntoLocations: migrate,
    reconstructPhantomCabinetLocations,
  } = require('../utils/migrate-cabinet-locations');
  try {
    const { copied, backfilledUuid } = await migrate(db);
    if (copied > 0) {
      console.log(`📍 Migrated ${copied} location(s) from cabinet_names → cabinet_locations (pending sync)`);
    }
    if (backfilledUuid > 0) {
      console.log(`📍 Backfilled uuid on ${backfilledUuid} cabinet_locations row(s) (pending sync)`);
    }
    const phantom = await reconstructPhantomCabinetLocations(db);
    if (phantom.inserted > 0) {
      console.log(`📍 Reconstructed ${phantom.inserted} missing cabinet location row(s) (pending sync)`);
    }
  } catch (e) {
    if (!/no such table/i.test(String(e.message || e))) {
      console.warn('migrateCabinetNamesIntoLocations:', e.message || e);
    }
  }
}

/**
 * Every downloaded change is looked up by uuid. Without these, each lookup scans
 * the whole table (about 60 ms per row on a 120k-row sys_charms).
 * Not UNIQUE: older databases can hold duplicate uuids.
 */
function installSyncLookupIndexes() {
  const { SYNC_TABLES } = require('../services/sync-tables');
  const indexes = SYNC_TABLES.map((table) => [`idx_${table}_uuid`, table, '(uuid)']);
  // Upload scans every synced table for synced = 0. A partial index keeps that
  // lookup to the handful of pending rows instead of the whole table.
  for (const table of SYNC_TABLES) {
    indexes.push([`idx_${table}_pending`, table, '(uuid) WHERE synced = 0']);
  }
  indexes.push(
    ['idx_session_node_maintenance_session_node', 'session_node_maintenance', '(session_id, node_id)'],
    ['idx_session_diagnostics_session_card', 'session_diagnostics', '(session_id, controller_name, card_number)'],
    ['idx_cabinets_pm_session_id', 'cabinets', '(pm_session_id)'],
    ['idx_sessions_customer_id', 'sessions', '(customer_id)'],
    ['idx_sessions_status', 'sessions', '(status)'],
    ['idx_nodes_customer_id', 'nodes', '(customer_id)'],
    ['idx_nodes_assigned_cabinet', 'nodes', '(assigned_cabinet_id)'],
    ['idx_sys_controllers_assigned_cabinet', 'sys_controllers', '(assigned_cabinet_id)'],
    ['idx_sys_workstations_assigned_cabinet', 'sys_workstations', '(assigned_cabinet_id)'],
    ['idx_sys_smart_switches_assigned_cabinet', 'sys_smart_switches', '(assigned_cabinet_id)'],
    ['idx_sys_charms_io_cards_assigned_cabinet', 'sys_charms_io_cards', '(assigned_cabinet_id)'],
    ['idx_sys_cards_customer_id', 'sys_cards', '(customer_id)'],
    ['idx_session_ii_documents_session', 'session_ii_documents', '(session_id)'],
    ['idx_session_ii_checklist_document', 'session_ii_checklist', '(document_id)'],
    ['idx_customer_notes_customer', 'customer_notes', '(customer_id)'],
    ['idx_customer_metric_history_customer', 'customer_metric_history', '(customer_id)'],
    ['idx_cabinet_locations_session', 'cabinet_locations', '(session_id)']
  );
  return new Promise((resolve) => {
    const started = Date.now();
    db.serialize(() => {
      for (const [indexName, table, cols] of indexes) {
        db.run(`CREATE INDEX IF NOT EXISTS ${indexName} ON ${table}${cols}`, (err) => {
          if (err && !/no such table|no such column/i.test(err.message)) {
            console.error(`❌ Error creating ${indexName}:`, err.message);
          }
        });
      }
      db.run('SELECT 1', () => {
        console.log(`✅ Sync lookup indexes ready (${Date.now() - started}ms)`);
        resolve();
      });
    });
  });
}

/** SQLite triggers for change_log — must run after all synced tables exist */
function installChangeLogTriggers() {
  const changeLogTables = [
    'users', 'customers', 'sessions', 'cabinets', 'nodes', 'session_node_maintenance',
    'cabinet_locations', 'session_pm_notes', 'session_diagnostics', 'session_ii_documents',
    'session_ii_equipment', 'session_ii_checklist', 'session_ii_equipment_used',
    'sys_workstations', 'sys_smart_switches', 'sys_io_devices', 'sys_controllers',
    'sys_charms_io_cards', 'sys_charms', 'sys_ams_systems', 'customer_metric_history', 'customer_notes',
    'dell_dispatches',
  ];

  return new Promise((resolve, reject) => {
    db.serialize(() => {
      for (const tbl of changeLogTables) {
        db.run(`DROP TRIGGER IF EXISTS trg_${tbl}_change_log_ins`);
        db.run(`DROP TRIGGER IF EXISTS trg_${tbl}_change_log_upd`);
        db.run(
          `CREATE TRIGGER IF NOT EXISTS trg_${tbl}_change_log_ins AFTER INSERT ON ${tbl}
           WHEN NEW.uuid IS NOT NULL AND TRIM(NEW.uuid) != '' AND COALESCE(NEW.synced, 0) = 0
           BEGIN
             INSERT INTO change_log (table_name, row_uuid, operation, created_at)
             VALUES ('${tbl}', NEW.uuid, 'upsert', CURRENT_TIMESTAMP);
           END`
        );
        db.run(
          `CREATE TRIGGER IF NOT EXISTS trg_${tbl}_change_log_upd AFTER UPDATE ON ${tbl}
           WHEN NEW.uuid IS NOT NULL AND TRIM(NEW.uuid) != '' AND (NEW.synced = 0 OR NEW.deleted = 1)
           BEGIN
             INSERT INTO change_log (table_name, row_uuid, operation, created_at)
             VALUES ('${tbl}', NEW.uuid, CASE WHEN NEW.deleted = 1 THEN 'delete' ELSE 'upsert' END, CURRENT_TIMESTAMP);
           END`
        );
      }
      db.run('SELECT 1', (err) => {
        if (err) reject(err);
        else {
          console.log('✅ change_log triggers installed');
          resolve();
        }
      });
    });
  });
}

// Create default admin user for tablet (sqlite3 async)
async function createDefaultUser() {
  const defaultUsername = 'admin';
  const defaultPassword = 'cabinet123';

  return new Promise(async (resolve, reject) => {
    try {
      db.get(
        'SELECT id FROM users WHERE username = ?',
        [defaultUsername],
        async (err, existingUser) => {
          if (err) {
            console.error('❌ Error checking for existing user:', err);
            return reject(err);
          }

          if (!existingUser) {
            const hashedPassword = await bcrypt.hash(defaultPassword, 10);
            db.run(
              'INSERT INTO users (username, password_hash, email) VALUES (?, ?, ?)',
              [defaultUsername, hashedPassword, 'admin@cabinet-pm.tablet'],
              function (err2) {
                if (err2) {
                  console.error('❌ Error creating default user:', err2);
                  return reject(err2);
                }
                console.log(
                  `✅ Default user created: ${defaultUsername} / ${defaultPassword}`
                );
                resolve();
              }
            );
          } else {
            console.log('✅ Default user already exists');
            resolve();
          }
        }
      );
    } catch (error) {
      console.error('❌ Error creating default user:', error);
      reject(error);
    }
  });
}

module.exports = { initializeDatabase };
