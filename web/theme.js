try {
  const theme = localStorage.getItem('st:theme');

  if (theme === 'light' || theme === 'dark')
    document.documentElement.dataset.theme = theme;
} catch { 
  /* storage unavailable: follow the system theme */
}
