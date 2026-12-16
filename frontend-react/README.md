# Cabinet PM - React Frontend

Modern React + Tailwind CSS frontend for the Cabinet PM Tablet Application.

## Development

### Prerequisites
- Node.js 16+ installed
- Backend server running on port 3000

### Setup
```bash
cd frontend-react
npm install
```

### Run Development Server
```bash
npm run dev
```

The development server will run on `http://localhost:5173` with API proxy to backend on port 3000.

### Build for Production
```bash
npm run build
```

This creates an optimized production build in the `dist/` directory.

## Tech Stack

- **React 18** - UI framework
- **Vite** - Build tool and dev server
- **Tailwind CSS** - Utility-first CSS framework
- **React Router** - Client-side routing

## Project Structure

```
src/
├── components/      # Reusable UI components
│   ├── Layout.jsx
│   └── ProtectedRoute.jsx
├── pages/          # Page components
│   ├── Login.jsx
│   ├── Dashboard.jsx
│   ├── Sessions.jsx
│   └── Customers.jsx
├── contexts/       # React contexts (Auth, etc.)
│   └── AuthContext.jsx
├── services/       # API service layer
│   └── api.js
├── App.jsx         # Main app component with routing
├── main.jsx        # Entry point
└── index.css       # Tailwind imports and global styles
```

## Features

- ✅ Modern, responsive UI with Tailwind CSS
- ✅ Component-based architecture
- ✅ Protected routes with authentication
- ✅ API service layer for backend communication
- ✅ Context-based state management
- ✅ Modal dialogs and form validation
- ✅ Search and filtering functionality
- ✅ Success/error messaging

## API Integration

The React app communicates with the backend through the API service layer (`src/services/api.js`). In development, Vite proxies API requests to the backend server.

## Deployment

The backend server automatically serves the React build when available. Simply build the React app and restart the backend:

```bash
cd frontend-react
npm run build
cd ..
npm start
```

The server will detect the build and serve it at `http://localhost:3000`.

## Known gaps (not yet ported from the legacy `frontend/`)

These are deliberately out of scope for the 2026-12 bug-fix round (see the audit
`frontend.md`); keep the legacy UI available until they are done:

- **I&I (Installation & Inspection) workflow** (UI-24): no React pages for I&I sessions,
  documents, equipment, checklists or the I&I PDF export. I&I sessions pulled from the
  master open in the PM session page.
- **Rack workstation / smart-switch pickers** (UI-23): racks show and keep already assigned
  workstations, but there is no picker to assign new workstations or switches.
- **Other legacy features** (UI-31): rename/delete locations and assign a location from the
  session page, cabinet CSV import (`/api/cabinets/bulk-import`), controller-usage view,
  diagnostics duplicate cleanup and multi-select error editing, node-type editing,
  light theme, session-type badge.

## Server contract the UI relies on

- Sync: `GET /api/sync/status`, `POST /api/sync/{full,push,pull}` (shapes in the audit
  `CONTRACT.md`); 409 while a sync is running.
- Session PDF: `POST /api/sessions/:id/pdf` returning `application/pdf` (falls back to
  `/export-pdfs` on 404). Cabinet PDF: `POST /api/cabinets/:id/pdf`.
- CSV history: `GET /api/csv-history` (array of `{customer_id, customer_name, node_count,
  imported_at, filename}`); a 404 shows a "not available" notice.
- Canonical field names sent: `redundant` (nodes), `error_description` (diagnostics),
  `location_id` (cabinet/rack create), customer `contact_person`/`email`/`phone`/`address`,
  cabinet `comments` (also mirrored into `inspection.comments`).
- Any 401 sends the user to the login page and back to the same route afterwards; the
  cabinet editor keeps an unsaved local draft and offers to restore it.
