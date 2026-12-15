const express = require('express');
const router = express.Router();
const db = require('../config/database');
const requireAuth = require('../middleware/auth');
const xml2js = require('xml2js');
const { randomUUID } = require('crypto');
const { resolveRegistryImportName } = require('../utils/registry-name');
const {
  pickReplacementRow,
  idsToRetire,
  registryValueUnchanged,
} = require('../utils/registry-replace');
const { replaceCustomerRows } = require('../utils/registry-rows');
const { bumpRegistryVersion, markCustomerRegistryForSync } = require('../utils/registry-version');
const { recordChangeForRow } = require('../utils/change-journal');
const { softDeleteSyncRow } = require('../utils/sync-write-helper');
const { REGISTRY_TABLES } = require('../services/sync-tables');
const { stampBlankMaintenanceNames } = require('../utils/stamp-node-names');

const MANUAL_REGISTRY_TABLES = {
  workstation: {
    table: 'sys_workstations',
    fields: [
      'model', 'type', 'redundant', 'software_revision', 'dv_hotfixes', 'os_name',
      'dell_service_tag_number', 'computer_model', 'bios_version', 'memory',
    ],
  },
  controller: {
    table: 'sys_controllers',
    fields: [
      'model', 'software_revision', 'hardware_revision', 'serial_number',
      'controller_free_memory', 'redundant',
    ],
  },
  switch: {
    table: 'sys_smart_switches',
    fields: ['model', 'software_revision', 'hardware_revision', 'serial_number'],
  },
  cioc: {
    table: 'sys_charms_io_cards',
    fields: [
      'model', 'software_revision', 'hardware_revision', 'serial_number', 'redundant',
    ],
  },
};

function notDeletedClause(alias = '') {
  const p = alias ? `${alias}.` : '';
  return `(${p}deleted IS NULL OR ${p}deleted = 0)`;
}

/**
 * DeltaV registration / AutoData XML → sys_* (+ customer fields). Callable from REST or bundled ZIP import.
 * @returns {Promise<{ success: true, payload: object } | { success: false, statusCode: number, payload: object }>}
 */
async function performSystemRegistryImport(customerId, xmlData) {
  console.log('🔵 [SYSTEM REGISTRY] Import request received for customer:', customerId);
  console.log('🔵 [SYSTEM REGISTRY] XML data length:', xmlData?.length || 0, 'characters');

  if (!xmlData) {
    return { success: false, statusCode: 400, payload: { error: 'No XML data provided' } };
  }

  try {
    // Configure parser to be more lenient with XML issues
    const parser = new xml2js.Parser({ 
      explicitArray: false,
      strict: false,  // Don't fail on invalid XML
      trim: true,     // Trim whitespace
      normalize: true, // Normalize whitespace
      normalizeTags: false, // Keep tag case as-is
      attrkey: 'attributes',
      charkey: 'value'
    });
    
    // Clean common XML issues before parsing
    let cleanedXml = xmlData;
    
    // Strip BOM (UTF-8: EF BB BF, UTF-16: FEFF/FFFE)
    cleanedXml = cleanedXml.replace(/^\uFEFF/, '');
    
    // Remove null bytes that sneak in from UTF-16 mis-reads
    cleanedXml = cleanedXml.replace(/\0/g, '');
    
    // Strip control characters (0x00-0x08, 0x0B, 0x0C, 0x0E-0x1F) except tab/newline/carriage-return
    cleanedXml = cleanedXml.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
    
    // Normalize the encoding declaration — once it's a JS string it's always UTF-8 compatible
    cleanedXml = cleanedXml.replace(
      /(<\?xml[^?]*?)encoding\s*=\s*["'][^"']*["']/i,
      '$1encoding="utf-8"'
    );
    
    // Fix unescaped ampersands (preserve valid entities)
    const entityPattern = /&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/g;
    if (entityPattern.test(cleanedXml)) {
      console.log('⚠️ [SYSTEM REGISTRY] Found unescaped ampersands, attempting to fix...');
      cleanedXml = cleanedXml.replace(entityPattern, '&amp;');
    }
    
    console.log('🔵 [SYSTEM REGISTRY] XML cleaned (BOM, encoding, control chars handled)');
    
    const result = await parser.parseStringPromise(cleanedXml);
    
    console.log('🔵 [SYSTEM REGISTRY] XML parsed successfully');
    console.log('🔵 [SYSTEM REGISTRY] Root keys:', Object.keys(result));
    
    // Extract the root element - handle both formats
    // The lenient parser upper-cases tag names (<Export> arrives as EXPORT).
    let root = result.Export || result.EXPORT || result.System || result.SYSTEM || result;
    
    // Check for DeltaV System Registration format
    // Structure: <registration><AutoData><DeltaVSystem>...
    if (result.registration || result.REGISTRATION) {
      const reg = result.registration || result.REGISTRATION;
      console.log('🔵 [SYSTEM REGISTRY] Detected DeltaV System Registration format');
      console.log('🔵 [SYSTEM REGISTRY] REGISTRATION keys:', Object.keys(reg));
      console.log('🔵 [SYSTEM REGISTRY] REGISTRATION type:', typeof reg);
      
      // Check for various casings of AutoData
      const autoData = reg.AutoData || reg.autodata || reg.AUTODATA || reg.autoData;
      
      if (autoData) {
        console.log('🔵 [SYSTEM REGISTRY] Found AutoData section');
        console.log('🔵 [SYSTEM REGISTRY] AutoData keys:', Object.keys(autoData));
        
        // Create a virtual root with the expected structure
        root = {};
        
        // Extract from DeltaVSystem (check various casings)
        const dvSys = autoData.DeltaVSystem || autoData.deltavSystem || autoData.DELTAVSYSTEM || autoData.deltavsystem;
        
        if (dvSys) {
          console.log('🔵 [SYSTEM REGISTRY] Found DeltaVSystem with keys:', Object.keys(dvSys));
          
          // Handle both uppercase and normal case
          root.Workstation = dvSys.Workstation || dvSys.WORKSTATION || dvSys.workstation;
          root.Controller = dvSys.Controller || dvSys.CONTROLLER || dvSys.controller;
          root.SmartSwitch = dvSys.SmartSwitch || dvSys.SMARTSWITCH || dvSys.smartswitch;
          root.CharmsIOCard = dvSys.CharmsIOCard || dvSys.CHARMSIOCARD || dvSys.charmsiocard;
          // Card may be under DeltaVSystem or at AutoData level — check both
          root.Card = dvSys.Card || dvSys.CARD || dvSys.card
                   || autoData.Card || autoData.CARD || autoData.card;
          // Ethernet I/O cards, SIS SZ controllers, LSN bridges (same shape as Controller for DB)
          root.EIOC = dvSys.EIOC || dvSys.eioc;
          root.SZController = dvSys.SZController || dvSys.szcontroller || dvSys.SZCONTROLLER;
          root.LocalSafetyNetworkBridge =
            dvSys.LocalSafetyNetworkBridge ||
            dvSys.localsafetynetworkbridge ||
            dvSys.LOCALSAFETYNETWORKBRIDGE;
          // SIS / CHARMs logic solvers — same nested Charm shape as CharmsIOCard
          root.CharmsSmartLogicSolver =
            dvSys.CharmsSmartLogicSolver ||
            dvSys.charmssmartlogicsolver ||
            dvSys.CHARMSSMARTLOGICSOLVER;
        } else {
          console.warn('⚠️ [SYSTEM REGISTRY] DeltaVSystem not found in AutoData');
          console.warn('⚠️ [SYSTEM REGISTRY] AutoData keys:', Object.keys(autoData));
        }
        
        // Extract from IOBusDevices (check various casings)
        const ioBus = autoData.IOBusDevices || autoData.iobusdevices || autoData.IOBUSDEVICES || autoData.ioBusDevices;
        
        if (ioBus) {
          console.log('🔵 [SYSTEM REGISTRY] Found IOBusDevices section');
          // Handle both uppercase and normal case
          root.IODevice = ioBus.IODevice || ioBus.IODEVICE || ioBus.iodevice;
        }
        
        // Extract AMSSystem (check various casings)
        const ams = autoData.AMSSystem || autoData.amssystem || autoData.AMSSYSTEM || autoData.amsSystem;
        
        if (ams) {
          console.log('🔵 [SYSTEM REGISTRY] Found AMSSystem section');
          root.AMSSystem = ams;
        }
        
        // Extract UserInfo (can be under AutoData or DeltaVSystem)
        const uInfo = autoData.UserInfo || autoData.USERINFO || autoData.userinfo || autoData.Userinfo;
        if (uInfo) {
          console.log('🔵 [SYSTEM REGISTRY] Found UserInfo under AutoData');
          root.UserInfo = uInfo;
        }
      } else {
        console.warn('⚠️ [SYSTEM REGISTRY] AutoData section not found in REGISTRATION');
        console.warn('⚠️ [SYSTEM REGISTRY] Available keys:', Object.keys(reg));
        console.warn('⚠️ [SYSTEM REGISTRY] First few chars of reg:', JSON.stringify(reg).substring(0, 500));
      }
      
      // Card table may also appear directly under registration or at result root
      if (!root.Card) {
        root.Card = reg.Card || reg.CARD || reg.card
                 || result.Card || result.CARD || result.card;
        if (root.Card) {
          console.log('🔵 [SYSTEM REGISTRY] Found Card table at registration/root level');
        }
      }

      // Also check for UserInfo directly under registration (not nested in AutoData)
      if (!root.UserInfo) {
        const uInfoReg = reg.UserInfo || reg.USERINFO || reg.userinfo || reg.Userinfo;
        if (uInfoReg) {
          console.log('🔵 [SYSTEM REGISTRY] Found UserInfo directly under registration');
          root.UserInfo = uInfoReg;
        }
      }
    }
    
    console.log('🔵 [SYSTEM REGISTRY] Using root element with keys:', Object.keys(root));
    
    // ─── Extract UserInfo and update customer record ───
    // Search EVERYWHERE in the parsed XML tree for the UserInfo table
    function findUserInfo(obj, depth = 0) {
      if (!obj || typeof obj !== 'object' || depth > 5) return null;
      // Direct match at this level
      const found = obj.UserInfo || obj.USERINFO || obj.userinfo || obj.Userinfo;
      if (found) return found;
      // Search one level deeper in known container keys
      for (const key of Object.keys(obj)) {
        if (typeof obj[key] === 'object' && obj[key] !== null) {
          const nested = obj[key].UserInfo || obj[key].USERINFO || obj[key].userinfo || obj[key].Userinfo;
          if (nested) return nested;
        }
      }
      return null;
    }
    
    let userInfo = findUserInfo(result);
    console.log('🔵 [SYSTEM REGISTRY] UserInfo search result:', userInfo ? 'FOUND' : 'not found at result level');
    
    // If not found at top level, search deeper in known DeltaV structures
    if (!userInfo) {
      const reg = result.registration || result.REGISTRATION;
      if (reg) {
        userInfo = findUserInfo(reg);
        console.log('🔵 [SYSTEM REGISTRY] UserInfo in registration:', userInfo ? 'FOUND' : 'not found');
      }
    }
    
    // Also check the root we built (in case it was in DeltaVSystem)
    if (!userInfo) {
      userInfo = findUserInfo(root);
    }
    
    // Debug: log all keys at each level to help diagnose
    if (!userInfo) {
      console.log('⚠️ [SYSTEM REGISTRY] UserInfo NOT found. Dumping XML structure for debugging:');
      console.log('  result keys:', Object.keys(result));
      for (const k of Object.keys(result)) {
        if (typeof result[k] === 'object' && result[k] !== null) {
          console.log(`  result.${k} keys:`, Object.keys(result[k]));
          for (const k2 of Object.keys(result[k])) {
            if (typeof result[k][k2] === 'object' && result[k][k2] !== null && !Array.isArray(result[k][k2])) {
              console.log(`    result.${k}.${k2} keys:`, Object.keys(result[k][k2]));
            }
          }
        }
      }
    }
    
    if (userInfo) {
      // If it's an array, take the first one
      const ui = Array.isArray(userInfo) ? userInfo[0] : userInfo;
      console.log('🔵 [SYSTEM REGISTRY] Found UserInfo with keys:', Object.keys(ui));
      
      // Flexible field getter - checks exact name, UPPER, lower, and common variations
      const getField = (obj, ...fieldNames) => {
        for (const fieldName of fieldNames) {
          const val = obj[fieldName] || obj[fieldName.toUpperCase()] || obj[fieldName.toLowerCase()];
          if (val) return val;
        }
        return null;
      };
      
      // Match exact Access DB column names: CompanyName, StreetAddress, City, State, ZipCode, 
      // Country, First, Middle, Last, Phone, Fax, Email, Mobile, DongleId
      const companyName = getField(ui, 'CompanyName', 'CompanyNa', 'Company');
      const streetAddr1 = getField(ui, 'StreetAddress', 'StreetAddress1', 'StreetAddre', 'Street', 'Address');
      const streetAddr2 = getField(ui, 'StreetAddress2');
      const streetAddress = [streetAddr1, streetAddr2].filter(Boolean).join(', ');
      const city = getField(ui, 'City');
      const state = getField(ui, 'State');
      const zip = getField(ui, 'ZipCode', 'Zip', 'PostalCode');
      const country = getField(ui, 'Country');
      const firstName = getField(ui, 'First', 'FirstName', 'ContactFirstName');
      const middleName = getField(ui, 'Middle', 'MiddleName');
      const lastName = getField(ui, 'Last', 'LastName', 'ContactLastName');
      const phone = getField(ui, 'Phone', 'PhoneNumber');
      const contactEmail = getField(ui, 'Email', 'ContactEmail');
      const mobile = getField(ui, 'Mobile', 'MobilePhone');
      const dongleId = getField(ui, 'DongleId', 'DongleID', 'Dongle');
      
      const contactPerson = [firstName, middleName, lastName].filter(Boolean).join(' ') || null;
      const contactPhone = phone || mobile || null;
      
      console.log('🔵 [SYSTEM REGISTRY] Extracted UserInfo:', {
        companyName, streetAddress, city, state, zip, country, contactPerson, contactPhone, contactEmail, dongleId
      });
      
      // Build dynamic UPDATE that only sets non-null fields (won't overwrite manually entered data with nulls).
      // Intentionally never set from XML: customers.name, customers.alias, system_username/system_password,
      // and other fields managed only in the customer profile UI — preserve user-entered aliases and identities.
      const updates = [];
      const values = [];
      
      if (companyName) { updates.push('company_name = ?'); values.push(companyName); }
      if (streetAddress) { updates.push('street_address = ?'); values.push(streetAddress); }
      if (city) { updates.push('city = ?'); values.push(city); }
      if (state) { updates.push('state = ?'); values.push(state); }
      if (zip) { updates.push('zip = ?'); values.push(zip); }
      if (country) { updates.push('country = ?'); values.push(country); }
      if (dongleId) { updates.push('dongle_id = ?'); values.push(dongleId); }
      if (contactPerson) { updates.push('contact_person = ?'); values.push(contactPerson); }
      if (contactEmail) { updates.push('email = ?'); values.push(contactEmail); }
      if (contactPhone) { updates.push('phone = ?'); values.push(contactPhone); }
      // Clear the old location field since we now have proper address fields
      if (streetAddress || city || state) {
        updates.push('location = NULL');
      }
      
      if (updates.length > 0) {
        updates.push('updated_at = CURRENT_TIMESTAMP');
        updates.push('synced = 0'); // so customer info is pushed to cloud and others get it on pull
        values.push(customerId);
        try {
          await db.prepare(`UPDATE customers SET ${updates.join(', ')} WHERE id = ?`).run(values);
          console.log(`✅ [SYSTEM REGISTRY] Updated customer with UserInfo: ${updates.length - 1} fields (marked unsynced for push)`);
        } catch (err) {
          console.error('⚠️ [SYSTEM REGISTRY] Error updating customer with UserInfo:', err.message);
        }
      }
    } else {
      console.log('⚠️ [SYSTEM REGISTRY] No UserInfo table found in XML (searched all levels)');
    }
    // ─── End UserInfo extraction ───
    
    // Check what table names are present
    const knownRootKeys = [
      'Workstation', 'Controller', 'SmartSwitch', 'IODevice', 'CharmsIOCard', 'Charm', 'AMSSystem',
      'UserInfo', 'EIOC', 'SZController', 'LocalSafetyNetworkBridge', 'CharmsSmartLogicSolver', 'Card'
    ];
    for (const key of knownRootKeys) {
      if (root[key] !== undefined) continue;
      const match = Object.keys(root).find((k) => k.toLowerCase() === key.toLowerCase());
      if (match) root[key] = root[match];
    }
    const availableTables = Object.keys(root).filter(key => knownRootKeys.includes(key));
    console.log('🔵 [SYSTEM REGISTRY] Available table names:', availableTables);
    
    if (availableTables.length === 0) {
      console.warn('⚠️ [SYSTEM REGISTRY] No recognized table names found in XML');
      console.warn('⚠️ [SYSTEM REGISTRY] Expected: Workstation, Controller, SmartSwitch, IODevice, CharmsIOCard, EIOC, SZController, LocalSafetyNetworkBridge, CharmsSmartLogicSolver, Charm, AMSSystem');
      console.warn('⚠️ [SYSTEM REGISTRY] Found keys:', Object.keys(root));
    }
    
    let stats = {
      workstations: 0,
      smartSwitches: 0,
      ioDevices: 0,
      controllers: 0,
      eioc: 0,
      szControllers: 0,
      localSafetyNetworkBridges: 0,
      charmsIOCards: 0,
      charmsSmartLogicSolvers: 0,
      charms: 0,
      amsSystems: 0,
      cards: 0
    };

    const asArray = (v) => {
      if (v == null) return [];
      return Array.isArray(v) ? v : [v];
    };
    
    const REGISTRY_SCREEN_BASE = {
      sys_workstations: 1000000,
      sys_controllers: 2000000,
      sys_smart_switches: 3000000,
      sys_charms_io_cards: 4000000,
    };

    async function openReplaceBook(table) {
      const rows = await db.prepare(
        `SELECT * FROM ${table} WHERE customer_id = ?`
      ).all([customerId]);
      const live = [];
      const retired = [];
      for (const row of rows) {
        if (Number(row.deleted || 0) === 1) retired.push(row);
        else live.push(row);
      }
      return { table, rows: live, retired, claimed: new Set(), kept: new Set(), used: false };
    }

    async function renameOpenMaintenance(table, rawId, newName) {
      const base = REGISTRY_SCREEN_BASE[table];
      if (!base || rawId == null) return;
      await db.prepare(
        `UPDATE session_node_maintenance
         SET node_name = ?, synced = 0, updated_at = CURRENT_TIMESTAMP
         WHERE node_id = ?
           AND COALESCE(deleted, 0) != 1
           AND session_id IN (
             SELECT id FROM sessions
             WHERE customer_id = ? AND COALESCE(status, '') != 'completed'
           )`
      ).run([newName, base + Number(rawId), customerId]);
    }

    // Upsert by exact name, or by the same name with different punctuation.
    // Rows left out of the file are soft-deleted after the section is imported.
    // Completed-session snapshots live in session_node_snapshots and are not changed.
    async function upsertPreservingAssignment(book, name, dataFields, dataValues) {
      book.used = true;
      const picked = pickReplacementRow(book.rows, book.retired, name, book.claimed);

      if (picked) {
        const existing = picked.row;
        const previousName = existing.name;
        book.claimed.add(String(existing.id));
        book.kept.add(String(existing.id));
        if (picked.revived) book.rows.push(existing);
        // An unchanged live machine is not rewritten, so it is not uploaded again.
        // A soft-deleted machine is always brought back.
        if (
          !picked.revived &&
          String(previousName) === String(name) &&
          dataFields.every((f, i) => registryValueUnchanged(existing[f], dataValues[i]))
        ) {
          return 'unchanged';
        }
        const setClauses = ['name = ?', ...dataFields.map((f) => `${f} = ?`)].join(', ');
        await db.prepare(
          `UPDATE ${book.table} SET ${setClauses}, deleted = 0, synced = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
        ).run([name, ...dataValues, existing.id]);
        existing.deleted = 0;
        existing.name = name;
        dataFields.forEach((f, i) => { existing[f] = dataValues[i]; });
        if (String(previousName) !== String(name)) {
          await renameOpenMaintenance(book.table, existing.id, name);
        }
        return 'updated';
      }

      const uuid = randomUUID();
      const allFields = ['customer_id', 'name', ...dataFields, 'uuid', 'synced', 'deleted'];
      const placeholders = allFields.map(() => '?').join(', ');
      const inserted = await db.prepare(
        `INSERT INTO ${book.table} (${allFields.join(', ')}, updated_at) VALUES (${placeholders}, CURRENT_TIMESTAMP)`
      ).run([customerId, name, ...dataValues, uuid, 0, 0]);
      const id = inserted.lastInsertRowid;
      book.rows.push({ id, name, assigned_cabinet_id: null });
      book.claimed.add(String(id));
      book.kept.add(String(id));
      return 'created';
    }

    async function retireMissing(book) {
      if (!book?.used) return 0;
      const staleIds = idsToRetire(book.rows, book.kept);
      let removed = 0;
      for (const id of staleIds) {
        const ok = await softDeleteSyncRow(db, book.table, id);
        if (ok) removed += 1;
      }
      if (removed > 0) {
        console.log(
          `🧹 [SYSTEM REGISTRY] Removed ${removed} ${book.table} row(s) that were not in this file. Session snapshots were not changed.`
        );
      }
      return removed;
    }

    let newCount = 0;
    let updatedCount = 0;
    let removedCount = 0;
    let unchangedCount = 0;

    const IO_DEVICE_FIELDS = ['bus_type', 'device_type', 'node', 'card', 'device_name', 'channel'];
    const CHARM_FIELDS = [
      'charms_io_card_name', 'name', 'model', 'software_revision', 'hardware_revision', 'serial_number',
    ];

    function countUpsert(result) {
      if (result === 'created') newCount++;
      else if (result === 'unchanged') unchangedCount++;
      else updatedCount++;
    }

    // Completed sessions keep the equipment name they were saved with. Fill a blank
    // name from the current registry before this import retires or renumbers rows.
    await stampBlankMaintenanceNames(db, customerId);

    const workstationBook = await openReplaceBook('sys_workstations');
    const switchBook = await openReplaceBook('sys_smart_switches');
    const controllerBook = await openReplaceBook('sys_controllers');
    const ciocBook = await openReplaceBook('sys_charms_io_cards');

    // Parse Workstation table
    if (root.Workstation) {
      const workstations = Array.isArray(root.Workstation) ? root.Workstation : [root.Workstation];
      console.log('🔵 [SYSTEM REGISTRY] Processing', workstations.length, 'workstations');
      
      for (const ws of workstations) {
        try {
          const getField = (obj, fieldName) => {
            return obj[fieldName] || obj[fieldName.toUpperCase()] || obj[fieldName.toLowerCase()] || null;
          };
          
          const wsName = resolveRegistryImportName(getField, ws, 'WS');
          if (!wsName) {
            console.warn('⚠️ [SYSTEM REGISTRY] Skipping workstation with no Name (and no serial/model to derive one)');
            continue;
          }

          const result = await upsertPreservingAssignment(workstationBook, wsName,
            ['model', 'type', 'redundant', 'software_revision', 'dv_hotfixes', 'os_name', 'ms_office_installed', 'terminal_server', 'domain_controller', 'iddc', 'dell_service_tag_number', 'computer_model', 'bios_version', 'memory'],
            [getField(ws, 'Model'), getField(ws, 'Type'), getField(ws, 'Redundant'), getField(ws, 'SoftwareRevision'), getField(ws, 'DVHotFixes'), getField(ws, 'OSName'), getField(ws, 'MSOfficeInstalled'), getField(ws, 'TerminalServer'), getField(ws, 'DomainController'), getField(ws, 'IDDC'), getField(ws, 'DellServiceTagNumber'), getField(ws, 'ComputerModel'), getField(ws, 'BIOSVersion'), getField(ws, 'Memory')]
          );
          stats.workstations++;
          countUpsert(result);
        } catch (err) {
          console.error('Error inserting workstation:', err);
        }
      }
    }
    removedCount += await retireMissing(workstationBook);
    
    // Parse SmartSwitch table
    if (root.SmartSwitch) {
      const switches = Array.isArray(root.SmartSwitch) ? root.SmartSwitch : [root.SmartSwitch];
      console.log('🔵 [SYSTEM REGISTRY] Processing', switches.length, 'smart switches');
      
      for (const sw of switches) {
        try {
          const getField = (obj, fieldName) => {
            return obj[fieldName] || obj[fieldName.toUpperCase()] || obj[fieldName.toLowerCase()] || null;
          };
          
          const swName = resolveRegistryImportName(getField, sw, 'SW');
          if (!swName) {
            console.warn('⚠️ [SYSTEM REGISTRY] Skipping smart switch with no Name');
            continue;
          }

          const result = await upsertPreservingAssignment(switchBook, swName,
            ['model', 'software_revision', 'hardware_revision', 'serial_number'],
            [getField(sw, 'Model'), getField(sw, 'SoftwareRevision'), getField(sw, 'HardwareRevision'), getField(sw, 'SerialNumber')]
          );
          stats.smartSwitches++;
          countUpsert(result);
        } catch (err) {
          console.error('Error inserting smart switch:', err);
        }
      }
    }
    removedCount += await retireMissing(switchBook);
    
    // Parse IODevice table
    if (root.IODevice) {
      const devices = Array.isArray(root.IODevice) ? root.IODevice : [root.IODevice];
      console.log('🔵 [SYSTEM REGISTRY] Processing', devices.length, 'I/O devices');

      const getField = (obj, fieldName) => {
        return obj[fieldName] || obj[fieldName.toUpperCase()] || obj[fieldName.toLowerCase()] || null;
      };
      const incoming = devices.map((dev) => ({
        bus_type: getField(dev, 'BusType'),
        device_type: getField(dev, 'DeviceType'),
        node: getField(dev, 'Node'),
        card: getField(dev, 'Card'),
        device_name: getField(dev, 'DeviceName'),
        channel: getField(dev, 'Channel'),
      }));
      const io = await replaceCustomerRows(db, customerId, 'sys_io_devices', IO_DEVICE_FIELDS, incoming);
      newCount += io.inserted;
      removedCount += io.removed;
      unchangedCount += io.unchanged;
      stats.ioDevices += incoming.length;
      console.log(
        `🔵 [SYSTEM REGISTRY] I/O devices: ${io.unchanged} unchanged, ${io.inserted} new, ${io.removed} removed`
      );
    }
    
    // Helper to extract channel count from a card model string e.g. "AI Card, 8 Ch." → 8
    const parseCardChannelCount = (model) => {
      if (!model) return null;
      const m = model.match(/(\d+)\s*Ch/i);
      return m ? parseInt(m[1], 10) : null;
    };

    // Clear existing cards before any controller is processed (fresh import each time)
    await db.prepare('DELETE FROM sys_cards WHERE customer_id = ?').run([customerId]);
    console.log('🔵 [IO-CARDS] Cleared existing cards for fresh import');

    // insertCard — shared helper used for cards nested in Controllers, EIOCs, etc.
    let _cardChannelSum = 0;
    let _cardCount      = 0;
    let _cardNoChannel  = 0;
    const channelBuckets = {};
    const insertCard = async (ctrl_name, card) => {
      const gf = (o, f) => o[f] || o[f.toUpperCase()] || o[f.toLowerCase()] || null;
      const name     = gf(card, 'Name') || '';
      const model    = gf(card, 'Model');
      const channels = parseCardChannelCount(model);
      if (channels) {
        _cardChannelSum += channels;
        channelBuckets[channels] = (channelBuckets[channels] || 0) + 1;
        console.log(`  📟 [IO-CARDS] ${ctrl_name}/${name} | "${model}" → ${channels} Ch`);
      } else {
        _cardNoChannel++;
        console.log(`  ⚠️  [IO-CARDS] ${ctrl_name}/${name} | "${model || '(no model)'}" → no Ch count`);
      }
      try {
        await db.prepare(`
          INSERT INTO sys_cards (
            customer_id, name, model, software_revision, hardware_revision, serial_number,
            redundant, partner_model, partner_software_revision, partner_hardware_revision,
            partner_serial_number, channel_count, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        `).run([
          customerId, name, model,
          gf(card, 'SoftwareRevision'), gf(card, 'HardwareRevision'), gf(card, 'SerialNumber'),
          gf(card, 'Redundant'), gf(card, 'PartnerModel'), gf(card, 'PartnerSoftwareRevision'),
          gf(card, 'PartnerHardwareRevision'), gf(card, 'PartnerSerialNumber'),
          channels
        ]);
        _cardCount++;
        stats.cards++;
      } catch (err) {
        console.error('Error inserting card:', err);
      }
    };

    // Parse Controller table — also extracts nested Card elements
    if (root.Controller) {
      const controllers = Array.isArray(root.Controller) ? root.Controller : [root.Controller];
      console.log('🔵 [SYSTEM REGISTRY] Processing', controllers.length, 'controllers');
      
      for (const ctrl of controllers) {
        try {
          const getField = (obj, fieldName) => {
            return obj[fieldName] || obj[fieldName.toUpperCase()] || obj[fieldName.toLowerCase()] || null;
          };
          
          const ctrlName = resolveRegistryImportName(getField, ctrl, 'CTRL');
          if (!ctrlName) {
            console.warn('⚠️ [SYSTEM REGISTRY] Skipping controller with no Name');
            continue;
          }

          const result = await upsertPreservingAssignment(controllerBook, ctrlName,
            ['model', 'software_revision', 'hardware_revision', 'serial_number', 'controller_free_memory', 'redundant', 'partner_model', 'partner_software_revision', 'partner_hardware_revision', 'partner_serial_number'],
            [getField(ctrl, 'Model'), getField(ctrl, 'SoftwareRevision'), getField(ctrl, 'HardwareRevision'), getField(ctrl, 'SerialNumber'), getField(ctrl, 'ControllerFreeMemory'), getField(ctrl, 'Redundant'), getField(ctrl, 'PartnerModel'), getField(ctrl, 'PartnerSoftwareRevision'), getField(ctrl, 'PartnerHardwareRevision'), getField(ctrl, 'PartnerSerialNumber')]
          );
          stats.controllers++;
          countUpsert(result);

          // Extract nested Card elements from this controller
          const nestedCards = ctrl.Card || ctrl.CARD || ctrl.card;
          if (nestedCards) {
            const cardList = Array.isArray(nestedCards) ? nestedCards : [nestedCards];
            console.log(`🔵 [IO-CARDS] Controller ${ctrlName} has ${cardList.length} card(s)`);
            for (const card of cardList) {
              await insertCard(ctrlName, card);
            }
          }
        } catch (err) {
          console.error('Error inserting controller:', err);
        }
      }
    }

    // EIOC, SZ (SIS) controllers, Local Safety Network bridges — same columns as Controller
    // Also extracts nested Card elements (same pattern as regular controllers)
    const importControllerLike = async (items, statKey, logLabel) => {
      const list = asArray(items);
      if (list.length === 0) return;
      console.log('🔵 [SYSTEM REGISTRY] Processing', list.length, logLabel);
      for (const ctrl of list) {
        try {
          const getField = (obj, fieldName) =>
            obj[fieldName] || obj[fieldName.toUpperCase()] || obj[fieldName.toLowerCase()] || null;
          const ctrlName = resolveRegistryImportName(getField, ctrl, 'CTRL');
          if (!ctrlName) {
            console.warn(`⚠️ [SYSTEM REGISTRY] Skipping ${logLabel} entry with no Name`);
            continue;
          }
          const result = await upsertPreservingAssignment(
            controllerBook,
            ctrlName,
            [
              'model', 'software_revision', 'hardware_revision', 'serial_number',
              'controller_free_memory', 'redundant', 'partner_model',
              'partner_software_revision', 'partner_hardware_revision', 'partner_serial_number'
            ],
            [
              getField(ctrl, 'Model'), getField(ctrl, 'SoftwareRevision'),
              getField(ctrl, 'HardwareRevision'), getField(ctrl, 'SerialNumber'),
              getField(ctrl, 'ControllerFreeMemory'), getField(ctrl, 'Redundant'),
              getField(ctrl, 'PartnerModel'), getField(ctrl, 'PartnerSoftwareRevision'),
              getField(ctrl, 'PartnerHardwareRevision'), getField(ctrl, 'PartnerSerialNumber')
            ]
          );
          stats[statKey]++;
          stats.controllers++;
          countUpsert(result);

          // Extract nested Card elements from this controller-like node
          const nestedCards = ctrl.Card || ctrl.CARD || ctrl.card;
          if (nestedCards) {
            const cardList = Array.isArray(nestedCards) ? nestedCards : [nestedCards];
            for (const card of cardList) {
              await insertCard(ctrlName, card);
            }
          }
        } catch (err) {
          console.error(`Error inserting ${logLabel}:`, err);
        }
      }
    };

    await importControllerLike(root.EIOC, 'eioc', 'EIOC (Ethernet I/O cards)');
    await importControllerLike(root.SZController, 'szControllers', 'SZ controllers (SIS)');
    await importControllerLike(
      root.LocalSafetyNetworkBridge,
      'localSafetyNetworkBridges',
      'Local Safety Network bridges'
    );
    removedCount += await retireMissing(controllerBook);
    
    // Charms I/O cards + CHARMs Smart Logic Solvers (SIS) — same table + nested Charm import
    const charmsCardSources = [
      ...asArray(root.CharmsIOCard).map((c) => ({ card: c, kind: 'cioc' })),
      ...asArray(root.CharmsSmartLogicSolver).map((c) => ({ card: c, kind: 'sisSolver' }))
    ];
    const incomingCharms = [];

    if (charmsCardSources.length > 0) {
      const cards = charmsCardSources.map((x) => x.card);
      console.log(
        '🔵 [SYSTEM REGISTRY] Processing',
        cards.length,
        'Charms I/O + Smart Logic Solver cards'
      );

      // Returns true when the charm is an empty/undefined slot with no real device.
      // Catches: blank fields, "Not available", "No Charm", "SIS_CHMIO_UNDEFINED_CHARM", etc.
      const UNDEFINED_CHARM_PATTERNS = [
        'not available', 'no charm', 'none', 'undefined',
        'sis_chmio_undefined_charm', 'undefined_charm', 'uninstalled'
      ];
      const isCharmEmpty = (model, swRev, hwRev, serial) => {
        const NA = (v) => {
          if (!v || v.trim() === '') return true;
          const lower = v.trim().toLowerCase();
          return UNDEFINED_CHARM_PATTERNS.some(p => lower === p || lower.includes(p));
        };
        return NA(model) && NA(swRev) && NA(hwRev) && NA(serial);
      };

      for (const { card, kind } of charmsCardSources) {
        try {
          const getField = (obj, fieldName) => {
            return obj[fieldName] || obj[fieldName.toUpperCase()] || obj[fieldName.toLowerCase()] || null;
          };
          
          const ciocName = resolveRegistryImportName(getField, card, 'CIOC');
          if (!ciocName) {
            console.warn('⚠️ [SYSTEM REGISTRY] Skipping Charms I/O card with no Name');
            continue;
          }

          const result = await upsertPreservingAssignment(ciocBook, ciocName,
            ['model', 'software_revision', 'hardware_revision', 'serial_number', 'redundant', 'partner_model', 'partner_software_revision', 'partner_hardware_revision', 'partner_serial_number'],
            [getField(card, 'Model'), getField(card, 'SoftwareRevision'), getField(card, 'HardwareRevision'), getField(card, 'SerialNumber'), getField(card, 'Redundant'), getField(card, 'PartnerModel'), getField(card, 'PartnerSoftwareRevision'), getField(card, 'PartnerHardwareRevision'), getField(card, 'PartnerSerialNumber')]
          );
          if (kind === 'sisSolver') stats.charmsSmartLogicSolvers++;
          else stats.charmsIOCards++;
          countUpsert(result);
          
          // Extract nested Charm elements from within this CharmsIOCard (check case variations)
          const nestedCharms = card.Charm || card.CHARM || card.charm;
          if (nestedCharms) {
            const charms = Array.isArray(nestedCharms) ? nestedCharms : [nestedCharms];
            console.log('🔵 [SYSTEM REGISTRY] Found', charms.length, 'nested Charms in', ciocName);
            
            for (const charm of charms) {
              const model   = getField(charm, 'Model');
              const swRev   = getField(charm, 'SoftwareRevision');
              const hwRev   = getField(charm, 'HardwareRevision');
              const serial  = getField(charm, 'SerialNumber');

              // Skip placeholder charms that carry no useful hardware data
              if (isCharmEmpty(model, swRev, hwRev, serial)) continue;

              incomingCharms.push({
                charms_io_card_name: ciocName,
                name: getField(charm, 'Name') || '',
                model,
                software_revision: swRev,
                hardware_revision: hwRev,
                serial_number: serial,
              });
            }
          }
        } catch (err) {
          console.error('Error inserting Charms IO / Smart Logic Solver card:', err);
        }
      }
    }
    
    // Also parse standalone Charm table (if they exist at root level)
    if (root.Charm) {
      const charms = Array.isArray(root.Charm) ? root.Charm : [root.Charm];
      console.log('🔵 [SYSTEM REGISTRY] Processing', charms.length, 'standalone Charms');
      
      // Reuse the same helper defined above for nested charms (or define it if
      // standalone charms appear without a CharmsIOCard section)
      const _UNDEFINED_CHARM_PATTERNS = [
        'not available', 'no charm', 'none', 'undefined',
        'sis_chmio_undefined_charm', 'undefined_charm', 'uninstalled'
      ];
      const _isCharmEmpty = typeof isCharmEmpty === 'function'
        ? isCharmEmpty
        : (model, swRev, hwRev, serial) => {
            const NA = (v) => {
              if (!v || v.trim() === '') return true;
              const lower = v.trim().toLowerCase();
              return _UNDEFINED_CHARM_PATTERNS.some(p => lower === p || lower.includes(p));
            };
            return NA(model) && NA(swRev) && NA(hwRev) && NA(serial);
          };

      for (const charm of charms) {
        try {
          const getField = (obj, fieldName) => {
            return obj[fieldName] || obj[fieldName.toUpperCase()] || obj[fieldName.toLowerCase()] || null;
          };

          const model  = getField(charm, 'Model');
          const swRev  = getField(charm, 'SoftwareRevision');
          const hwRev  = getField(charm, 'HardwareRevision');
          const serial = getField(charm, 'SerialNumber');

          // Skip placeholder charms with no useful hardware data
          if (_isCharmEmpty(model, swRev, hwRev, serial)) continue;

          incomingCharms.push({
            charms_io_card_name: null,
            name: getField(charm, 'Name') || '',
            model,
            software_revision: swRev,
            hardware_revision: hwRev,
            serial_number: serial,
          });
        } catch (err) {
          console.error('Error reading charm:', err);
        }
      }
    }
    removedCount += await retireMissing(ciocBook);

    // CHARMs: keep rows that did not change (same uuid, nothing to upload),
    // add new ones, and soft-delete ones that are no longer in the file.
    if (charmsCardSources.length > 0 || root.Charm) {
      const charmResult = await replaceCustomerRows(db, customerId, 'sys_charms', CHARM_FIELDS, incomingCharms);
      newCount += charmResult.inserted;
      removedCount += charmResult.removed;
      unchangedCount += charmResult.unchanged;
      stats.charms += incomingCharms.length;
      console.log(
        `🔵 [SYSTEM REGISTRY] CHARMs: ${charmResult.unchanged} unchanged, ${charmResult.inserted} new, ${charmResult.removed} removed`
      );
    }
    
    // After all CIOC/Charm inserts: repair any NULL ids caused by the TEXT column
    // migration removing AUTOINCREMENT. Assign ROWID so every record has a stable id.
    await db.prepare(`UPDATE sys_charms_io_cards SET id = CAST(rowid AS TEXT) WHERE customer_id = ? AND id IS NULL`).run([customerId]);
    await db.prepare(`UPDATE sys_charms SET id = CAST(rowid AS TEXT) WHERE customer_id = ? AND id IS NULL`).run([customerId]);

    // Log active charm count (real charms only — undefined/No Charm slots were skipped above)
    const activeCharmRow = await db.prepare(
      `SELECT COUNT(*) as cnt FROM sys_charms WHERE customer_id = ? AND (deleted IS NULL OR deleted = 0)`
    ).get([customerId]).catch(() => null);
    console.log(`✅ [IO-CHARMS] ${activeCharmRow?.cnt ?? 0} active CHARMs stored (undefined/No Charm slots excluded)`);
    console.log(`📊 [IO-CHARMS] Each active CHARM = 1 IO point`);

    // Parse AMSSystem table
    if (root.AMSSystem) {
      const ams = Array.isArray(root.AMSSystem) ? root.AMSSystem[0] : root.AMSSystem;
      
      try {
        const getField = (obj, fieldName) => {
          return obj[fieldName] || obj[fieldName.toUpperCase()] || obj[fieldName.toLowerCase()] || null;
        };
        
        // AMS doesn't have assignment tracking, safe to use INSERT OR REPLACE
        const existingAms = await db.prepare('SELECT id, software_revision, deleted FROM sys_ams_systems WHERE customer_id = ?').get([customerId]);
        const amsRevision = getField(ams, 'SoftwareRevision');
        if (
          existingAms &&
          Number(existingAms.deleted || 0) !== 1 &&
          registryValueUnchanged(existingAms.software_revision, amsRevision)
        ) {
          unchangedCount++;
        } else if (existingAms) {
          await db.prepare(`UPDATE sys_ams_systems SET software_revision = ?, deleted = 0, synced = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run([amsRevision, existingAms.id]);
          updatedCount++;
        } else {
          await db.prepare(
            `INSERT INTO sys_ams_systems (customer_id, software_revision, uuid, synced, deleted, updated_at) VALUES (?, ?, ?, 0, 0, CURRENT_TIMESTAMP)`
          ).run([customerId, getField(ams, 'SoftwareRevision'), randomUUID()]);
          newCount++;
        }
        stats.amsSystems++;
      } catch (err) {
        console.error('Error inserting AMS system:', err);
      }
    }
    
    // Card summary — cards were extracted inline from each Controller/EIOC above
    console.log(`✅ [IO-CARDS] ${_cardCount} cards stored total across all controllers`);
    console.log(`📊 [IO-CARDS] Total channel IO points from cards: ${_cardChannelSum}`);
    console.log(`📊 [IO-CARDS] Channel breakdown:`, channelBuckets);
    if (_cardNoChannel > 0) {
      console.log(`⚠️  [IO-CARDS] ${_cardNoChannel} card(s) had no recognizable Ch count — contributed 0 IO points`);
    }
    if (_cardCount === 0) {
      console.log('⚠️  [IO-CARDS] No cards found — verify controllers have nested <Card> elements in the XML');
    }

    // If no standard tables found, provide helpful message
    const totalImported = Object.values(stats).reduce((a, b) => a + b, 0);
    if (totalImported === 0) {
      console.warn('⚠️ [SYSTEM REGISTRY] No data was imported!');
      console.warn('⚠️ [SYSTEM REGISTRY] This usually means the XML structure doesn\'t match the expected format.');
      console.warn('⚠️ [SYSTEM REGISTRY] Please check the sample XML file for the correct format.');
    }
    
    // IO subsystem summary log
    const finalCardRow = await db.prepare(
      `SELECT COUNT(*) as cnt, COALESCE(SUM(channel_count),0) as total FROM sys_cards WHERE customer_id = ?`
    ).get([customerId]).catch(() => null);
    const finalCharmRow = await db.prepare(
      `SELECT COUNT(*) as cnt FROM sys_charms WHERE customer_id = ? AND (deleted IS NULL OR deleted = 0)`
    ).get([customerId]).catch(() => null);
    const totalIO = (finalCardRow?.total || 0) + (finalCharmRow?.cnt || 0);
    console.log(`🎯 [IO-SUBSYSTEM] Total IO for this site:`);
    console.log(`   Cards: ${finalCardRow?.cnt || 0} cards × their Ch count = ${finalCardRow?.total || 0} channel IO points`);
    console.log(`   CHARMs: ${finalCharmRow?.cnt || 0} active CHARMs = ${finalCharmRow?.cnt || 0} IO points`);
    console.log(`   TOTAL IO: ${totalIO}`);

    console.log('✅ [SYSTEM REGISTRY] Import completed successfully');
    console.log('✅ [SYSTEM REGISTRY] Stats:', JSON.stringify(stats, null, 2));
    console.log(
      `✅ [SYSTEM REGISTRY] New: ${newCount}, Updated: ${updatedCount}, Removed: ${removedCount}, Unchanged: ${unchangedCount}`
    );
    console.log('💡 [SYSTEM REGISTRY] PM Sessions will now read directly from System Registry tables');

    // Other tablets refresh this customer's whole registry when the version moves,
    // so only move it when something in the registry actually changed.
    if (newCount + updatedCount + removedCount > 0) {
      await bumpRegistryVersion(db, customerId);
    }
    const importedRows = Object.values(stats).reduce((n, v) => n + (Number(v) || 0), 0);
    if (importedRows > 0) {
      await db.prepare(
        'UPDATE customers SET registry_imported_at = CURRENT_TIMESTAMP, synced = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
      ).run([customerId]);
    }
    const syncMarked = await markCustomerRegistryForSync(db, customerId);
    console.log(
      `✅ [SYSTEM REGISTRY] ${syncMarked.rows} registry row(s) waiting to upload (customer ${customerId})`
    );
    
    return {
      success: true,
      payload: {
        success: true,
        message: 'System registry imported successfully - ready for PM sessions',
        stats,
        newCount,
        updatedCount,
        removedCount,
        unchangedCount,
      },
    };
  } catch (error) {
    console.error('❌ [SYSTEM REGISTRY] Import error:', error);
    console.error('❌ [SYSTEM REGISTRY] Error stack:', error.stack);
    
    // Provide helpful error messages based on the error type
    let userMessage = 'Failed to parse XML data';
    let helpText = '';
    
    if (error.message.includes('Invalid character entity')) {
      userMessage = 'XML contains invalid character entities';
      helpText = 'This usually means there are unescaped special characters (like & or <) in the data. ' +
                 'Try opening the XML in a text editor and searching for line ' + 
                 (error.message.match(/Line: (\d+)/) ? error.message.match(/Line: (\d+)/)[1] : 'unknown') +
                 '. Look for ampersands (&) that should be &amp; or other special characters.';
    } else if (error.message.includes('Unclosed tag') || error.message.includes('Unexpected close tag')) {
      userMessage = 'XML has malformed tags';
      helpText = 'One or more XML tags are not properly closed or nested.';
    } else if (error.message.includes('Attribute without value')) {
      userMessage = 'XML has attributes without values';
      helpText = 'All XML attributes must have values in quotes.';
    }
    
    console.error('❌ [SYSTEM REGISTRY] User message:', userMessage);
    console.error('❌ [SYSTEM REGISTRY] Help text:', helpText);

    return {
      success: false,
      statusCode: 500,
      payload: {
        error: userMessage,
        details: error.message,
        help: helpText,
        lineNumber: error.message.match(/Line: (\d+)/) ? error.message.match(/Line: (\d+)/)[1] : null,
      },
    };
  }
}

router.post('/api/customers/:customerId/system-registry/import', requireAuth, async (req, res) => {
  const result = await performSystemRegistryImport(req.params.customerId, req.body.xmlData);
  if (!result.success) {
    return res.status(result.statusCode).json(result.payload);
  }
  res.json(result.payload);
});

const REGISTRY_IMPORT_COUNT_TABLES = [
  ['workstations', 'sys_workstations'],
  ['controllers', 'sys_controllers'],
  ['smart_switches', 'sys_smart_switches'],
  ['charms_io_cards', 'sys_charms_io_cards'],
  ['io_devices', 'sys_io_devices'],
  ['charms', 'sys_charms'],
  ['ams_systems', 'sys_ams_systems'],
];

function emptyRegistryCounts() {
  return {
    workstations: 0,
    controllers: 0,
    smart_switches: 0,
    charms_io_cards: 0,
    io_devices: 0,
    charms: 0,
    ams_systems: 0,
    last_dates: [],
  };
}

// Get system registry import overview for ALL customers
router.get('/api/system-registry/imports', requireAuth, async (req, res) => {
  try {
    const customers = await db.prepare('SELECT id, name, location FROM customers WHERE deleted = 0 OR deleted IS NULL ORDER BY name').all([]);

    // One GROUP BY per table instead of 7 COUNT/MAX queries per customer.
    // sys_charms can be 80k+ rows; the old per-customer loop scanned it for every customer.
    const statsByCustomer = new Map();
    for (const [key, table] of REGISTRY_IMPORT_COUNT_TABLES) {
      const rows = await db.prepare(
        `SELECT customer_id, COUNT(*) as count, MAX(updated_at) as last_update FROM ${table} GROUP BY customer_id`
      ).all([]);
      for (const row of rows) {
        const id = String(row.customer_id);
        if (!statsByCustomer.has(id)) statsByCustomer.set(id, emptyRegistryCounts());
        const stats = statsByCustomer.get(id);
        stats[key] = row.count || 0;
        if (row.last_update) stats.last_dates.push(row.last_update);
      }
    }

    const imports = customers.map((customer) => {
      const stats = statsByCustomer.get(String(customer.id)) || emptyRegistryCounts();
      const totalNodes = stats.workstations + stats.controllers + stats.smart_switches + stats.charms_io_cards;
      const totalAll = totalNodes + stats.io_devices + stats.charms + stats.ams_systems;
      const lastImport = stats.last_dates.length > 0 ? stats.last_dates.sort().reverse()[0] : null;

      return {
        customer_id: customer.id,
        customer_name: customer.name,
        customer_location: customer.location,
        has_import: totalAll > 0,
        workstations: stats.workstations,
        controllers: stats.controllers,
        smart_switches: stats.smart_switches,
        charms_io_cards: stats.charms_io_cards,
        io_devices: stats.io_devices,
        charms: stats.charms,
        ams_systems: stats.ams_systems,
        total_assignable: totalNodes,
        total_all: totalAll,
        last_import: lastImport
      };
    });

    res.json(imports);
  } catch (error) {
    console.error('Get system registry imports error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Get system registry summary for a customer
router.get('/api/customers/:customerId/system-registry/summary', requireAuth, async (req, res) => {
  const customerId = req.params.customerId;
  
  try {
    const nd = notDeletedClause();
    const workstations = await db.prepare(`SELECT COUNT(*) as count FROM sys_workstations WHERE customer_id = ? AND ${nd}`).get([customerId]);
    const smartSwitches = await db.prepare(`SELECT COUNT(*) as count FROM sys_smart_switches WHERE customer_id = ? AND ${nd}`).get([customerId]);
    const ioDevices = await db.prepare(`SELECT COUNT(*) as count FROM sys_io_devices WHERE customer_id = ? AND ${nd}`).get([customerId]);
    const controllers = await db.prepare(`SELECT COUNT(*) as count FROM sys_controllers WHERE customer_id = ? AND ${nd}`).get([customerId]);
    const charmsIOCards = await db.prepare(`SELECT COUNT(*) as count FROM sys_charms_io_cards WHERE customer_id = ? AND ${nd}`).get([customerId]);
    const charms = await db.prepare(`SELECT COUNT(*) as count FROM sys_charms WHERE customer_id = ? AND ${nd}`).get([customerId]);
    const amsSystems = await db.prepare(`SELECT COUNT(*) as count FROM sys_ams_systems WHERE customer_id = ? AND ${nd}`).get([customerId]);

    const fhxDv = await Promise.all([
      db.prepare('SELECT COUNT(*) as count FROM dv_modules WHERE customer_id = ?').get([customerId]),
      db.prepare('SELECT COUNT(*) as count FROM dv_pid_modules WHERE customer_id = ?').get([customerId]),
      db.prepare('SELECT COUNT(*) as count FROM dv_ai_modules WHERE customer_id = ?').get([customerId]),
      db.prepare('SELECT COUNT(*) as count FROM dv_ao_modules WHERE customer_id = ?').get([customerId]),
      db.prepare('SELECT COUNT(*) as count FROM dv_di_modules WHERE customer_id = ?').get([customerId]),
      db.prepare('SELECT COUNT(*) as count FROM dv_do_modules WHERE customer_id = ?').get([customerId]),
    ]);
    const fhxModules = {
      modules: fhxDv[0]?.count || 0,
      pid: fhxDv[1]?.count || 0,
      ai: fhxDv[2]?.count || 0,
      ao: fhxDv[3]?.count || 0,
      di: fhxDv[4]?.count || 0,
      do: fhxDv[5]?.count || 0,
    };
    const fhxModuleTotal =
      fhxModules.modules +
      fhxModules.pid +
      fhxModules.ai +
      fhxModules.ao +
      fhxModules.di +
      fhxModules.do;

    res.json({
      workstations: workstations?.count || 0,
      smartSwitches: smartSwitches?.count || 0,
      ioDevices: ioDevices?.count || 0,
      controllers: controllers?.count || 0,
      charmsIOCards: charmsIOCards?.count || 0,
      charms: charms?.count || 0,
      amsSystems: amsSystems?.count || 0,
      fhxModules,
      fhxModuleTotal,
    });
  } catch (error) {
    console.error('Get summary error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

const FHX_MODULE_TABLE_BY_KIND = {
  modules: 'dv_modules',
  pid: 'dv_pid_modules',
  ai: 'dv_ai_modules',
  ao: 'dv_ao_modules',
  di: 'dv_di_modules',
  do: 'dv_do_modules',
};

router.get('/api/customers/:customerId/system-registry/fhx-modules/:kind', requireAuth, async (req, res) => {
  const customerId = req.params.customerId;
  const kind = (req.params.kind || '').toLowerCase();
  const table = FHX_MODULE_TABLE_BY_KIND[kind];

  if (!table) {
    return res.status(400).json({ error: 'Invalid kind. Use: modules, pid, ai, ao, di, do' });
  }

  try {
    const orderCol =
      kind === 'modules'
        ? `COALESCE(NULLIF(TRIM(module), ''), '-')`
        : `COALESCE(NULLIF(TRIM(tag_name), ''), NULLIF(TRIM(module_name), ''), '-')`;

    const rows = await db
      .prepare(`SELECT * FROM ${table} WHERE customer_id = ? ORDER BY ${orderCol}`)
      .all([customerId]);

    res.json(rows);
  } catch (error) {
    console.error('[FHX modules list]', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Get workstations for a customer
router.get('/api/customers/:customerId/system-registry/workstations', requireAuth, async (req, res) => {
  const customerId = req.params.customerId;
  
  try {
    const workstations = await db.prepare(
      `SELECT * FROM sys_workstations WHERE customer_id = ? AND ${notDeletedClause()} ORDER BY name`
    ).all([customerId]);
    res.json(workstations);
  } catch (error) {
    console.error('Get workstations error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Get controllers for a customer
router.get('/api/customers/:customerId/system-registry/controllers', requireAuth, async (req, res) => {
  const customerId = req.params.customerId;
  
  try {
    const controllers = await db.prepare(
      `SELECT * FROM sys_controllers WHERE customer_id = ? AND ${notDeletedClause()} ORDER BY name`
    ).all([customerId]);
    res.json(controllers);
  } catch (error) {
    console.error('Get controllers error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Get smart switches for a customer
router.get('/api/customers/:customerId/system-registry/switches', requireAuth, async (req, res) => {
  const customerId = req.params.customerId;
  
  try {
    const switches = await db.prepare(
      `SELECT * FROM sys_smart_switches WHERE customer_id = ? AND ${notDeletedClause()} ORDER BY name`
    ).all([customerId]);
    res.json(switches);
  } catch (error) {
    console.error('Get switches error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Get I/O devices for a customer
router.get('/api/customers/:customerId/system-registry/iodevices', requireAuth, async (req, res) => {
  const customerId = req.params.customerId;
  
  try {
    const devices = await db.prepare('SELECT * FROM sys_io_devices WHERE customer_id = ? ORDER BY node, card, channel').all([customerId]);
    res.json(devices);
  } catch (error) {
    console.error('Get I/O devices error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Get Charms I/O cards for a customer
router.get('/api/customers/:customerId/system-registry/charms-io-cards', requireAuth, async (req, res) => {
  const customerId = req.params.customerId;
  
  try {
    const cards = await db.prepare(
      `SELECT * FROM sys_charms_io_cards WHERE customer_id = ? AND ${notDeletedClause()} ORDER BY name`
    ).all([customerId]);
    res.json(cards);
  } catch (error) {
    console.error('Get Charms I/O cards error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Get Charms for a customer
router.get('/api/customers/:customerId/system-registry/charms', requireAuth, async (req, res) => {
  const customerId = req.params.customerId;
  
  try {
    // Order by CIOC name first, then charm name for proper grouping
    const charms = await db.prepare('SELECT * FROM sys_charms WHERE customer_id = ? ORDER BY charms_io_card_name, name').all([customerId]);
    console.log('📊 [SYSTEM REGISTRY] Loaded', charms.length, 'charms for customer', customerId);
    
    // Log grouping info
    const grouped = {};
    charms.forEach(charm => {
      const cioc = charm.charms_io_card_name || 'Standalone';
      grouped[cioc] = (grouped[cioc] || 0) + 1;
    });
    console.log('📊 [SYSTEM REGISTRY] Charms by CIOC:', grouped);
    
    res.json(charms);
  } catch (error) {
    console.error('Get Charms error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Get IO cards for a customer (Card table from sys reg)
router.get('/api/customers/:customerId/system-registry/cards', requireAuth, async (req, res) => {
  const customerId = req.params.customerId;
  try {
    const cards = await db.prepare('SELECT * FROM sys_cards WHERE customer_id = ? ORDER BY name').all([customerId]);
    res.json(cards);
  } catch (error) {
    console.error('Get IO cards error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Get total IO channel count for a customer (sum of channel_count from sys_cards)
router.get('/api/customers/:customerId/system-registry/total-io', requireAuth, async (req, res) => {
  const customerId = req.params.customerId;
  try {
    const row = await db.prepare(
      'SELECT COUNT(*) as card_count, COALESCE(SUM(channel_count), 0) as total_channels FROM sys_cards WHERE customer_id = ?'
    ).get([customerId]);
    res.json({ card_count: row?.card_count || 0, total_channels: row?.total_channels || 0 });
  } catch (error) {
    console.error('Get total IO error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Get AMS system for a customer
router.get('/api/customers/:customerId/system-registry/ams-system', requireAuth, async (req, res) => {
  const customerId = req.params.customerId;
  
  try {
    const amsSystem = await db.prepare('SELECT * FROM sys_ams_systems WHERE customer_id = ? LIMIT 1').get([customerId]);
    res.json(amsSystem || null);
  } catch (error) {
    console.error('Get AMS system error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Delete all system registry data for a customer (soft-delete synced tables for cloud push)
router.delete('/api/customers/:customerId/system-registry', requireAuth, async (req, res) => {
  const customerId = req.params.customerId;
  
  try {
    for (const table of REGISTRY_TABLES) {
      const rows = await db.prepare(
        `SELECT id FROM ${table} WHERE customer_id = ? AND COALESCE(deleted, 0) != 1`
      ).all([customerId]);
      for (const row of rows) {
        await softDeleteSyncRow(db, table, row.id);
      }
    }

    // Local-only tables — hard delete is fine
    await db.prepare('DELETE FROM sys_cards WHERE customer_id = ?').run([customerId]);
    await db.prepare('DELETE FROM dv_modules WHERE customer_id = ?').run([customerId]);
    await db.prepare('DELETE FROM dv_pid_modules WHERE customer_id = ?').run([customerId]);
    await db.prepare('DELETE FROM dv_ai_modules WHERE customer_id = ?').run([customerId]);
    await db.prepare('DELETE FROM dv_ao_modules WHERE customer_id = ?').run([customerId]);
    await db.prepare('DELETE FROM dv_di_modules WHERE customer_id = ?').run([customerId]);
    await db.prepare('DELETE FROM dv_do_modules WHERE customer_id = ?').run([customerId]);
    await db.prepare('DELETE FROM dv_fhx_import_meta WHERE customer_id = ?').run([customerId]);

    await bumpRegistryVersion(db, customerId);
    
    res.json({ success: true, message: 'System registry data deleted' });
  } catch (error) {
    console.error('Delete system registry error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Rebuild charms table (removes UNIQUE constraint for duplicate names across CIOCs)
router.post('/api/system-registry/rebuild-charms-table', requireAuth, async (req, res) => {
  try {
    console.log('🔧 Rebuilding sys_charms table...');
    
    // Drop and recreate table
    await db.prepare('DROP TABLE IF EXISTS sys_charms').run();
    await db.prepare(`
      CREATE TABLE sys_charms (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        charms_io_card_name TEXT,
        name TEXT NOT NULL,
        model TEXT,
        software_revision TEXT,
        hardware_revision TEXT,
        serial_number TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (customer_id) REFERENCES customers(id)
      )
    `).run();
    
    console.log('✅ sys_charms table rebuilt successfully');
    
    res.json({ 
      success: true, 
      message: 'Charms table rebuilt. Please re-import your system registry data.' 
    });
  } catch (error) {
    console.error('Rebuild charms table error:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// CIOC + Charm count stats for a customer
router.get('/api/customers/:customerId/system-registry/cioc-stats', requireAuth, async (req, res) => {
  const customerId = parseInt(req.params.customerId);
  try {
    const ciocRow  = await db.prepare(
      `SELECT COUNT(*) as cnt FROM sys_charms_io_cards WHERE customer_id = ? AND COALESCE(deleted,0)=0`
    ).get([customerId]);
    const charmRow = await db.prepare(
      `SELECT COUNT(*) as cnt FROM sys_charms WHERE customer_id = ? AND COALESCE(deleted,0)=0`
    ).get([customerId]);
    res.json({ cioc_count: ciocRow?.cnt || 0, charm_count: charmRow?.cnt || 0 });
  } catch (err) {
    console.error('CIOC stats error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Manually add a workstation, controller, switch, or CIOC (when SMS/XML omits virtual stations, etc.)
router.post('/api/customers/:customerId/system-registry/nodes', requireAuth, async (req, res) => {
  const customerId = parseInt(req.params.customerId, 10);
  const { category, name, ...rest } = req.body || {};
  const config = MANUAL_REGISTRY_TABLES[category];

  if (!config) {
    return res.status(400).json({ error: 'Invalid category. Use workstation, controller, switch, or cioc.' });
  }
  const trimmedName = String(name || '').trim();
  if (!trimmedName) {
    return res.status(400).json({ error: 'Name is required' });
  }

  try {
    const customer = await db.prepare('SELECT id FROM customers WHERE id = ?').get([customerId]);
    if (!customer) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    const existing = await db.prepare(
      `SELECT id FROM ${config.table} WHERE customer_id = ? AND name = ? AND ${notDeletedClause()}`
    ).get([customerId, trimmedName]);
    if (existing) {
      return res.status(409).json({ error: `A ${category} named "${trimmedName}" already exists for this customer` });
    }

    const dataValues = config.fields.map((f) => (rest[f] != null && String(rest[f]).trim() !== '' ? String(rest[f]).trim() : null));
    const allFields = ['customer_id', 'name', ...config.fields, 'uuid', 'synced', 'deleted'];
    const placeholders = allFields.map(() => '?').join(', ');
    const values = [customerId, trimmedName, ...dataValues, randomUUID(), 0, 0];

    const result = await db.prepare(
      `INSERT INTO ${config.table} (${allFields.join(', ')}, updated_at) VALUES (${placeholders}, CURRENT_TIMESTAMP)`
    ).run(values);

    const row = await db.prepare(`SELECT * FROM ${config.table} WHERE id = ?`).get([result.lastInsertRowid]);
    await bumpRegistryVersion(db, customerId);
    await recordChangeForRow(db, config.table, row, 'upsert');
    console.log(`✅ [MANUAL REGISTRY] Added ${category} "${trimmedName}" for customer ${customerId}`);
    res.status(201).json({ success: true, category, row });
  } catch (error) {
    console.error('Manual registry create error:', error);
    res.status(500).json({ error: error.message || 'Database error' });
  }
});

// Soft-delete a manually added (or any) registry node
router.delete('/api/customers/:customerId/system-registry/nodes/:category/:rowId', requireAuth, async (req, res) => {
  const customerId = parseInt(req.params.customerId, 10);
  const rowId = parseInt(req.params.rowId, 10);
  const config = MANUAL_REGISTRY_TABLES[req.params.category];

  if (!config || !rowId) {
    return res.status(400).json({ error: 'Invalid category or id' });
  }

  try {
    const result = await db.prepare(
      `UPDATE ${config.table} SET deleted = 1, synced = 0, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND customer_id = ? AND ${notDeletedClause()}`
    ).run([rowId, customerId]);

    if (result.changes === 0) {
      return res.status(404).json({ error: 'Node not found' });
    }
    await bumpRegistryVersion(db, customerId);
    const row = await db.prepare(`SELECT * FROM ${config.table} WHERE id = ?`).get([rowId]);
    if (row?.uuid) await recordChangeForRow(db, config.table, row, 'delete');
    res.json({ success: true });
  } catch (error) {
    console.error('Manual registry delete error:', error);
    res.status(500).json({ error: error.message || 'Database error' });
  }
});

router.performSystemRegistryImport = performSystemRegistryImport;
module.exports = router;
