# Ignore tree canopy when computing shade in v1

City Pack builds drop LiDAR vegetation points and compute Shade from buildings and terrain only. Portugal's LiDAR captures trees in leaf, so treating canopy as solid would mark deciduous avenues such as Avenida da Liberdade as dark canyons all winter, and even in leaf trees cast dappled light rather than building gloom. A reader may expect trees in a shade model; we left them out on purpose, and a later version could add a separate "dappled" layer at roughly double the pack size.
