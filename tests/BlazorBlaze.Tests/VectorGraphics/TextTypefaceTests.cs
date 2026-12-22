using BlazorBlaze.VectorGraphics;
using SkiaSharp;

namespace ModelingEvolution.BlazorBlaze.Tests.VectorGraphics;

/// <summary>
/// The client draws text with the font it ships, not the platform's default typeface: a character the typeface has no glyph for is drawn
/// as a hollow box (glyph id 0), and the WebAssembly player's default has none for the lead-in's warning sign or the arrow (seen in the
/// native player, 2026-12-22).
/// </summary>
public class TextTypefaceTests
{
    // What the rocket-welder overlay draws beyond basic Latin: the lead-in's sign, Polish letters, the arrow, the degree and the times sign.
    private const string Drawn = "⚠ąęłńśźżćóŁ→°×";

    [Fact]
    public void Every_character_the_overlay_draws_has_a_glyph_in_the_text_typeface()
    {
        var (_, font) = SKPaintCache.Instance.GetTextPaint(SKColors.White, 14);

        var glyphs = font.GetGlyphs(Drawn);

        var boxes = Drawn.EnumerateRunes().Zip(glyphs).Where(drawn => drawn.Second == 0).Select(drawn => drawn.First.ToString());
        boxes.Should().BeEmpty("a character with glyph id 0 is drawn as a hollow box");
    }

    [Fact]
    public void The_text_typeface_is_the_font_the_client_ships()
    {
        var (_, font) = SKPaintCache.Instance.GetTextPaint(SKColors.White, 14);

        font.Typeface.FamilyName.Should().Be("DejaVu Sans", "every player draws the same glyphs from the one font the client ships");
    }
}
