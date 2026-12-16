===============================================
   Cabinet PM Tablet Application
   ECI Industrial Solutions
===============================================

RUNNING THE APPLICATION
----------------------
Double-click cabinet-pm-tablet.exe. It starts a local web server (port 3000
by default) and opens your browser. If the browser does not open, go to
http://localhost:3000

Sign in with the admin account you were given and change its password
(the factory default must not stay in use).

CONFIGURATION (config.json next to the exe)
------------------------------------------
  mongodbUri       Master MongoDB used for sync, e.g.
                   mongodb://<server>:27017/cabinet_pm_db
                   (the MONGODB_URI environment variable overrides it)
  port             Web server port (PORT environment variable overrides it)
  host             Address to listen on. "0.0.0.0" (default) allows other
                   devices on the network to reach the app; "127.0.0.1"
                   restricts it to this computer. (HOST overrides it)
  autoOpenBrowser  true/false

DATA AND BACKUPS
---------------
data\cabinet_pm_tablet.db     The local database (with -wal / -shm files
                              while the app runs: copy all three, or stop
                              the app first, when copying the database).
data\backups\                 Automatic copies taken before upgrades and
                              once a day at startup (newest 10 kept).
data\session-secret           Per-install secret for login sessions.
logs\error.log                Errors.

Only one copy of the app can run at a time (data\cabinet_pm.lock).
