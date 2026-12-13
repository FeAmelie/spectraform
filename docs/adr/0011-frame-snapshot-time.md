# ADR 0011: Rationaler FrameSnapshot- und Seek-Contract

## Status

Akzeptiert

## Kontext

Preview und Export benötigen denselben unveränderlichen Frame-Zustand, ohne eine zweite Clock-Familie einzuführen. Der bestehende `PlaybackClock` ist die autoritative Preview-Zeitquelle; ADR 0008 definiert den frameweisen Export. Der `RuntimeContext` enthält weiterhin nur statische Sitzungs- und Projektlaufzeitdaten.

## Entscheidung

`FrameSnapshotV1` ist eine additive V1-Contract-Erweiterung. Er trägt Frame-Index, rationale FPS und Zeit, Projekt-Seed, Viewport, unveränderliche Controls sowie Projekt- und Control-Revision. `FrameSnapshotFactory` adaptiert den bestehenden `PlaybackClock` für Preview und erfasst dessen Position deterministisch als rationale Nanosekunden. Die Exportzeit wird ausschließlich als `frameIndex * fpsDenominator / fpsNumerator` berechnet.

Die Aktivierung erzeugt eine unveränderliche `FrameRuntimeContextV1`-Hülle aus statischem `RuntimeContextV1` und validiertem Snapshot. Der vorherige Runtime-Kontext wird nie verändert. Unbekannte Major-Versionen, ungültige Revisionen, nicht-finite Werte, fehlende Pflicht-Controls und inkonsistente rationale Zeit scheitern vor dieser Aktivierung.

Die V1-Form ist geschlossen: unbekannte sowie vorgezogene Foreground-, Masken-, Final-Color-, Alpha- und kombinierte Budgetfelder werden abgelehnt. Nach erfolgreicher Validierung übernimmt die Aktivierung eine defensive, tief eingefrorene Kopie des Snapshots; spätere Änderungen an Eingabeobjekten können den aktiven Zustand nicht verändern.

Stabile Sub-Seeds werden ausschließlich aus Projekt-Seed und stabilen Layer-/Objekt-IDs abgeleitet. Wall-Clock-Zeit und ungesetzte Zufallsquellen sind im Snapshot-Pfad ausgeschlossen. Preview-Pausen frieren die vom `PlaybackClock` gelieferte Position ein; Export-Seeks sind zustandslos und liefern für denselben Frame dieselbe Auswertung wie lineares Stepping.

## Verworfene Alternativen

- Eine konkurrierende Preview-/Export-Clock oder neue Clock-Typfamilie wird abgelehnt.
- Mutierende Frame-Felder im statischen `RuntimeContextV1` werden abgelehnt.
- Zeitstempel aus `Date`, `performance` oder ungesetzte Zufallswerte werden abgelehnt.

## Begrenzung

Foreground-Objekte und -Gruppen, Masken, finale Farbe/Alpha sowie kombinierte Budgetfelder gehören nicht zu `FrameSnapshotV1`. `FG-READY` bleibt blockiert, bis ein späterer eigener Contract und eine Migration diese Felder einführen.

## Konsequenzen

- Preview und Export konsumieren denselben validierten Frame-Zustand.
- Direkter Seek und lineares Stepping sind für einen Frame identisch.
- Fehler können keinen teilweise aktivierten Frame-Kontext hinterlassen.
- Foreground- und Compositing-Fähigkeiten werden durch diesen Contract nicht vorgezogen.
