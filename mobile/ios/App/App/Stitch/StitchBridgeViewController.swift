import UIKit
import WebKit
import Capacitor

/// The app's one screen: Capacitor's web view with Stitch's own plugins (the iOS side of the contracts in
/// mobile/src/device/plugin.ts, src/bridge/net.ts, src/bridge/files.ts), the same near-black under everything so
/// nothing flashes while the page loads or the keyboard moves, and a swipe from the left edge that works like
/// Android's back button (a native arrow follows the finger; releasing past the line sends StitchDevice's `back`).
class StitchBridgeViewController: CAPBridgeViewController, UIGestureRecognizerDelegate {
    static let background = UIColor(red: 7 / 255, green: 6 / 255, blue: 11 / 255, alpha: 1)

    private(set) weak var device: StitchDevicePlugin?
    private var loadingObservation: NSKeyValueObservation?
    private let backArrow = BackSwipeArrow()
    private var edgePan: UIScreenEdgePanGestureRecognizer?

    override func capacitorDidLoad() {
        let device = StitchDevicePlugin()
        self.device = device
        bridge?.registerPluginInstance(device)
        bridge?.registerPluginInstance(StitchNetPlugin())
        bridge?.registerPluginInstance(StitchMediaPlugin())
        bridge?.registerPluginInstance(StitchScanPlugin())
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Self.background
        guard let web = webView else { return }
        // Transparent until the first page has loaded (an opaque WKWebView paints white before its first frame),
        // then opaque again, which composites faster.
        web.isOpaque = false
        web.backgroundColor = Self.background
        web.scrollView.backgroundColor = Self.background
        web.underPageBackgroundColor = Self.background
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.bounces = false
        web.scrollView.alwaysBounceVertical = false
        web.scrollView.alwaysBounceHorizontal = false
        web.allowsBackForwardNavigationGestures = false
        loadingObservation = web.observe(\.isLoading, options: [.new]) { [weak web] _, change in
            guard change.newValue == false else { return }
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { web?.isOpaque = true }
        }

        let pan = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(edgeSwipe(_:)))
        pan.edges = .left
        pan.delegate = self
        pan.cancelsTouchesInView = true
        pan.isEnabled = false // the phone shell turns it on (StitchDevice.setBackGesture); tablets keep the dock's edge free
        web.addGestureRecognizer(pan)
        edgePan = pan
        view.addSubview(backArrow)
    }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        device?.insetsChanged()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        device?.insetsChanged()
    }

    /// The phone shell wants the back swipe; tablets (the dock lives on the left edge) don't.
    func setBackGesture(_ on: Bool) {
        DispatchQueue.main.async { [weak self] in self?.edgePan?.isEnabled = on }
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
        false
    }

    @objc private func edgeSwipe(_ g: UIScreenEdgePanGestureRecognizer) {
        let x = g.translation(in: view).x
        let y = g.location(in: view).y
        switch g.state {
        case .began:
            backArrow.begin(at: y, in: view.bounds)
        case .changed:
            backArrow.move(to: x, y: y)
        case .ended:
            let go = backArrow.armed || g.velocity(in: view).x > 900 && x > 40
            backArrow.end(go: go)
            if go { device?.backGesture() }
        default:
            backArrow.end(go: false)
        }
    }
}

/// The arrow that follows a back swipe: a frosted disc with a chevron sliding in from the left edge with some
/// resistance, lit and pulsing once (with a tick) when letting go would go back.
final class BackSwipeArrow: UIView {
    private let disc = UIVisualEffectView(effect: UIBlurEffect(style: .systemUltraThinMaterialDark))
    private let chevron = UIImageView(image: UIImage(systemName: "chevron.left", withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold)))
    private let haptic = UIImpactFeedbackGenerator(style: .light)
    private(set) var armed = false
    private static let size: CGFloat = 40
    private static let threshold: CGFloat = 72

    init() {
        super.init(frame: CGRect(x: 0, y: 0, width: Self.size, height: Self.size))
        isUserInteractionEnabled = false
        alpha = 0
        disc.frame = bounds
        disc.layer.cornerRadius = Self.size / 2
        disc.clipsToBounds = true
        disc.layer.borderWidth = 1
        disc.layer.borderColor = UIColor.white.withAlphaComponent(0.12).cgColor
        addSubview(disc)
        chevron.tintColor = UIColor.white.withAlphaComponent(0.85)
        chevron.contentMode = .center
        chevron.frame = bounds
        addSubview(chevron)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    func begin(at y: CGFloat, in bounds: CGRect) {
        armed = false
        haptic.prepare()
        layer.removeAllAnimations()
        center = CGPoint(x: -Self.size / 2, y: min(max(y, 80), bounds.height - 80))
        transform = .identity
        alpha = 0
    }

    func move(to x: CGFloat, y: CGFloat) {
        // Follows the finger at first, then slower and slower (rubber band), never further than ~70 pt in.
        let pulled = 70 * (1 - exp(-max(0, x) / 90))
        center = CGPoint(x: -Self.size / 2 + pulled + 6, y: center.y + (y - center.y) * 0.25)
        alpha = min(1, max(0, x) / 36)
        let nowArmed = x >= Self.threshold
        if nowArmed != armed {
            armed = nowArmed
            if armed { haptic.impactOccurred() }
            UIView.animate(withDuration: 0.32, delay: 0, usingSpringWithDamping: 0.55, initialSpringVelocity: 0.8, options: [.allowUserInteraction, .beginFromCurrentState]) {
                self.transform = nowArmed ? CGAffineTransform(scaleX: 1.12, y: 1.12) : .identity
                self.chevron.tintColor = nowArmed ? .white : UIColor.white.withAlphaComponent(0.85)
                self.disc.layer.borderColor = UIColor.white.withAlphaComponent(nowArmed ? 0.3 : 0.12).cgColor
            }
        }
    }

    func end(go: Bool) {
        armed = false
        UIView.animate(withDuration: go ? 0.22 : 0.28, delay: 0, options: [.curveEaseOut, .beginFromCurrentState]) {
            if go {
                self.center.x += 14
                self.transform = CGAffineTransform(scaleX: 0.8, y: 0.8)
            } else {
                self.center.x = -Self.size / 2
                self.transform = .identity
            }
            self.alpha = 0
        }
    }
}
