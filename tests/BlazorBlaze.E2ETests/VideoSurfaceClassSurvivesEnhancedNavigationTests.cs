using FluentAssertions;
using Microsoft.Playwright;
using Microsoft.Playwright.NUnit;
using NUnit.Framework;

namespace BlazorBlaze.E2ETests;

/// <summary>
/// Bug 591 slice B: in the native player, Teach → run (an enhanced navigation that keeps the run page's VideoSurface
/// alive) left the live picture blank. Blazor's enhanced-navigation DOM sync writes the server's &lt;html class&gt;
/// back over the live one, which drops the client-only <c>np-video</c>; the surviving adapter is not re-created,
/// so nothing put the class back and native-player.css painted the page opaque over the video.
/// The real video-surface.js runs in Chromium here; the class reset is what Blazor's DomSync does
/// (setAttribute("class", serverValue) on document.documentElement).
/// </summary>
[TestFixture]
public sealed class VideoSurfaceClassSurvivesEnhancedNavigationTests : PageTest
{
    private const string Origin = "http://blazorblaze.test";

    private static string WwwRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "BlazorBlaze.sln")))
            dir = dir.Parent;
        dir.Should().NotBeNull("the test runs inside the blazor-blaze repository");
        return Path.Combine(dir!.FullName, "src", "BlazorBlaze.Server", "wwwroot");
    }

    [SetUp]
    public async Task ServeTheRealModule()
    {
        var wwwroot = WwwRoot();
        await Page.RouteAsync($"{Origin}/**", async route =>
        {
            var path = new Uri(route.Request.Url).AbsolutePath.TrimStart('/');
            if (path == "")
            {
                await route.FulfillAsync(new() { ContentType = "text/html", Body =
                    "<!doctype html><html class=\"kiosk hide-cursor\"><body><div id=\"v\" style=\"width:320px;height:180px\"></div></body></html>" });
                return;
            }
            var file = Path.Combine(wwwroot, path);
            if (!File.Exists(file)) { await route.FulfillAsync(new() { Status = 404 }); return; }
            await route.FulfillAsync(new() { ContentType = "text/javascript", Body = await File.ReadAllTextAsync(file) });
        });
        await Page.GotoAsync(Origin + "/");
        await Page.EvaluateAsync(@"async () => {
            const m = await import('/video-surface.js');
            window.__adapter = m.createAdapter(document.getElementById('v'), 'p1', { invokeMethodAsync() { return Promise.resolve(); } });
        }");
    }

    private Task<string> HtmlClass() => Page.EvaluateAsync<string>("() => document.documentElement.className");

    [Test]
    public async Task Enhanced_navigation_resetting_the_html_class_keeps_np_video_while_an_adapter_is_alive()
    {
        (await HtmlClass()).Should().Contain("np-video", "a live adapter marks the page see-through");

        // What Blazor's enhanced navigation does to <html> when the server's markup has no np-video.
        await Page.EvaluateAsync("() => document.documentElement.setAttribute('class', 'kiosk hide-cursor')");
        await Page.WaitForTimeoutAsync(200);

        (await HtmlClass()).Split(' ').Should().Contain("np-video",
            "the VideoSurface survived the navigation, so the page must stay see-through over the native video");
    }

    [Test]
    public async Task After_the_last_adapter_is_disposed_a_class_reset_does_not_bring_np_video_back()
    {
        await Page.EvaluateAsync("() => window.__adapter.dispose()");
        (await HtmlClass()).Split(' ').Should().NotContain("np-video");

        await Page.EvaluateAsync("() => document.documentElement.setAttribute('class', 'kiosk hide-cursor')");
        await Page.WaitForTimeoutAsync(200);

        (await HtmlClass()).Split(' ').Should().NotContain("np-video", "no video is on the page, so it must paint its own background");
    }
}
