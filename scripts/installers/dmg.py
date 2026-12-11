from pathlib import Path

app = Path(defines['app'])
files = [str(app)]
symlinks = {'Applications': '/Applications'}
background = 'builtin-arrow'
window_rect = ((180, 160), (520, 300))
icon_locations = {app.name: (125, 150), 'Applications': (395, 150)}
icon_size = 100
text_size = 13
