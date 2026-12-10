---
name: energy-saving
description: Use when the household asks to save energy, or before they leave the house.
---

1. Call `energy_report` to see which lights are on and how the heating compares with the weather outside.
2. List the lights that are on and offer to turn them off. Turn off only the ones the household agrees to, with `set_light`; each change still needs the usual approval.
3. If the heating target is above 20 °C, suggest lowering it by 1 °C (each degree saves about 6% of heating energy). You cannot change the thermostat yourself, so say how.
4. End with one line on what changed and what is still on.
