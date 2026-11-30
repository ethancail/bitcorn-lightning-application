try { if (/^http:\/\/localhost:517[345]$/.test(location.origin)) { localStorage.setItem("bitcorn_setup_done", "1"); } } catch (e) {}
